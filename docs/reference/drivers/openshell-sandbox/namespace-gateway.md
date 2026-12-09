# Namespace-owned OpenShell gateways

The bundled OpenShell Sandbox no longer provisions an OpenShell Gateway during
Namespace setup. It rejects `gateway.namespaceGatewayResources` and
`gateway.readiness`. Configure a separately installed Gateway in the OpenShell
Backend. See [managed execution](../kubernetes-openshell-compute.md).
