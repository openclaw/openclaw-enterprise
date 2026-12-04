# OpenShell Backend

The [Sandbox](../../drivers/sandbox/openshell/driver.ts),
[Credential Proxy](../../drivers/credential-proxy/openshell/driver.ts) and
[CredentialService](../../drivers/credential-service/openshell/README.md) use the same
Gateway client. Start in the Driver for decisions about a Sandbox, credential
delivery or Source ownership. Start here for how OCC talks to OpenShell.

| File                                         | Responsibility                                                                               |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [backend.ts](backend.ts)                     | Resolves the Gateway endpoint, manages clients and checks Workspace and Provider identities. |
| [gateway-client.ts](gateway-client.ts)       | Loads the [Gateway protobuf](proto/gateway.proto) and sends gRPC requests.                   |
| [gateway-errors.ts](gateway-errors.ts)       | Translates Gateway failures and identifies which requests OCC can retry.                     |
| [service-transport.ts](service-transport.ts) | Connects to services through the Gateway over HTTP or WebSocket.                             |

`clientForNamespace` reuses an ordinary client for each resolved endpoint.
To read a [Provider credential](../../drivers/credential-service/openshell/provider.ts)
or reveal a [Workspace Secret](../../drivers/credential-service/openshell/workspace-secret.ts),
CredentialService calls `credentialClientForNamespace`. It uses the operator's TLS
identity and a separate cache. `OpenShellGateway.close()` closes both sets of clients.

The [supervisor middleware](supervisor-middleware/binding.ts) handles requests
in the other direction. The OpenShell supervisor calls a listener such as the
[Plugin Request Guard](../../plugin-request-guard.ts). That listener uses a
[separate protocol](supervisor-middleware/proto/supervisor_middleware.proto).
