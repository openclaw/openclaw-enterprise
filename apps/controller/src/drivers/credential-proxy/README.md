# Credential Proxy Drivers

[Installation configuration](../../composition/installation-config.ts) pairs
each bundled [Credential Proxy](../../../../../packages/contracts/src/drivers/credential-proxy/index.ts)
with its [Sandbox Driver](../sandbox/README.md). The Sandbox prepares the
execution. The Proxy delivers credentials to it and checks delivery.

## OpenShell

The [OpenShell Proxy](openshell/driver.ts) attaches Providers to the Sandbox.
The selected [CredentialService](../credential-service/README.md) determines who owns
the Provider and when the Proxy can remove it.

| CredentialService | What happens on delivery and withdrawal                                                                                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OCC          | The Proxy creates a [delivery copy](openshell/pushed-provider.ts) in the Gateway. It checks ownership before updating or retiring that copy.                                             |
| OpenShell    | The Proxy attaches the [Source's existing Provider](../credential-service/openshell/provider.ts). Detaching it leaves the Provider available to other Agents. CredentialService owns its lifetime. |

For repository access, start with [repository-policy.ts](openshell/repository-policy.ts).
[Admission](../../composition/openshell-credential-admission.ts) derives the
allowed requests from the grants. The Proxy and [Sandbox](../sandbox/openshell/driver.ts)
use the same rules to narrow those requests and build the deployment policy.
The [OpenShell Backend](../../backends/openshell/README.md) supplies the Gateway client.

## Strands Box

The [Strands Box Proxy](strands-box/driver.ts) writes and verifies Kubernetes
Secrets for the execution. The [Sandbox](../sandbox/strands-box/driver.ts)
uses the Proxy's `stockCredentialProjection` when it checks the bindings before
release. See the [launcher checks](../sandbox/strands-box/release.ts) for how
the Sandbox verifies which configuration the launcher read.
