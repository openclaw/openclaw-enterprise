# OpenShell Backend

The [Sandbox](../../drivers/sandbox/openshell/driver.ts),
[Credential Proxy](../../drivers/credential-proxy/openshell/driver.ts) and
[TokenService](../../drivers/token-service/openshell/README.md) use the same
Gateway client. Start in the Driver for decisions about a Sandbox, credential
delivery or Source ownership. Start here for how OCC talks to OpenShell.

| File                                         | Responsibility                                                                               |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [backend.ts](backend.ts)                     | Resolves the Gateway endpoint, manages clients and checks Workspace and Provider identities. |
| [workspace.ts](workspace.ts)                 | Creates the Namespace Workspace, checks ownership and confirms removal.                      |
| [gateway-client.ts](gateway-client.ts)       | Loads the [Gateway protobuf](proto/gateway.proto) and sends gRPC requests.                   |
| [gateway-errors.ts](gateway-errors.ts)       | Translates Gateway failures and identifies which requests OCC can retry.                     |
| [service-transport.ts](service-transport.ts) | Connects to services through the Gateway over HTTP or WebSocket.                             |

The Sandbox runs Workspace setup and cleanup when selected. Otherwise
TokenService runs them. Both use Compute's placement. The
[Namespace lifecycle](../../../../../docs/reference/drivers/namespace-lifecycle.md)
records the cleanup owner before setup. With OpenShell custody, OCC checks the
Gateway store identity on retry and deletion. A Sandbox without OpenShell custody
uses the Gateway address because it can provision its own Gateway during setup.

`clientForNamespace` reuses an ordinary client for each resolved endpoint.
To read a [Provider credential](../../drivers/token-service/openshell/provider.ts)
or reveal a [Workspace Secret](../../drivers/token-service/openshell/workspace-secret.ts),
TokenService calls `credentialClientForNamespace`. It uses the operator's TLS
identity and a separate cache. `OpenShellGateway.close()` closes both sets of clients.
