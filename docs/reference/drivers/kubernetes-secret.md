# Kubernetes Secret Driver

OCC TokenService uses the [Secret Driver](secret.md) for internal Source and
Client storage. To give an Agent a credential, [register a Source](../credential-sources.md#register-a-source)
and bind its ID. Compute manages [runtime copies](kubernetes-compute/storage-and-credentials.md#runtime-credentials)
in the workload namespace. OpenShell TokenService keeps its own credentials.

## Requirements

The operator configures encryption at rest, protects backups and limits
Kubernetes audit events for Secrets to metadata. A stored value must be a
nonempty UTF-8 string without NUL bytes, at most 65,536 bytes. The owning
operation can impose a smaller limit.

## Configure the driver

Select the bundled driver in the trusted Installation startup YAML. The API and
worker must read the same file through `OCC_CONFIG_PATH`.

```yaml
drivers:
  secret:
    id: secret-kubernetes
    configuration:
      authentication:
        mode: inCluster
```

The driver also supports an explicit kubeconfig for local verification:

```yaml
drivers:
  secret:
    id: secret-kubernetes
    configuration:
      authentication:
        mode: kubeconfig
        kubeconfigPath: /secure/operator/oce-kubeconfig
        context: oce-production
```

The driver does not accept installed packages, injected Kubernetes clients,
ambient kubeconfig fallback, unverified TLS, caller-selected Kubernetes
namespaces, or caller-selected Kubernetes Secret names. Backend identity is
OCC-owned metadata.

<a id="installation-private-oauth-client-secrets"></a>

## TokenService private custody

By default, Helm creates a private namespace for OCC TokenService and grants
the API and Worker access. OCC uses this store for Source values and Client
credentials, including OAuth client secrets and GitHub App signing keys.

For a new [OpenShell TokenService](../credential-sources/openshell.md) Installation,
you can omit `drivers.secret` from the Installation YAML and set
`installation.provisionSecretStore` to `false` in Helm values. Helm then skips the
private namespace and its access grants. When provisioning is off, startup rejects the Kubernetes Secret Driver.
The [Vault Driver](vault-private-store.md) does not need this namespace. Kubernetes Compute still creates
[revision copies](kubernetes-compute/storage-and-credentials.md#runtime-credentials)
in workload namespaces.

Outside Helm, set `OCC_INSTALLATION_SECRET_NAMESPACE` to a dedicated namespace
for the Driver. It defaults to `oce-installation-secrets`. Grant the API permission
to get, create, update, and delete Secrets there. Grant the Worker get and delete.
Keep tenant workloads and tenant RoleBindings out of this namespace.

The Driver creates one Opaque Secret per private address. A Source address identifies its Namespace and Source. A Client address identifies the Client in its registered scope. Before using or deleting a Secret, the Driver checks the Installation ID, private address and Driver identity. Kubernetes checks the resource version on replacement and deletion.

The API replaces the value with a removal marker before it requests deletion. This erases the credential even if a finalizer delays deletion. The Worker uses its existing read and delete permissions for cleanup. The Driver checks for absence after a requested deletion. While Kubernetes holds the object for deletion, the Driver refuses to use or replace it. See [how OCC retires Source material](secret.md#source-and-client-storage).

If Kubernetes returns an object that fails ownership checks, the Driver requests deletion
with the returned UID and resource version. These checks protect a replacement or changed
object. The Driver reads the address again. If the object remains or the read fails, OCC
reports uncertain cleanup. For example, a finalizer can delay deletion. Check the address
and ownership before taking action.

## Update and redeploy

Replace a static credential through its [Source](../credential-sources.md#update-a-source).
For a startup binding, deploy a new revision and verify an authorized operation.
Restarting a Pod on the same revision can reuse its previous copy. See
[Gateway startup credentials](kubernetes-compute/gateway-credentials.md).

## Delete

Use the owning [Source](../credential-sources.md#delete-a-source) or Client
operation. The Driver verifies ownership before it requests deletion. A missing
object satisfies deletion. A pending deletion, a different owner or an
unavailable store prevents confirmation.

## Troubleshooting

- If startup rejects the store identity, check that the API and Worker select
  the same Driver, Installation and storage namespace. Keep the identity marker.
- If cleanup remains pending, check the original object's deletion status and
  the responsible controller. Retry through OCC after the controller finishes.
- If a Gateway receives an earlier value, check its admitted revision and its
  [delivery copy](kubernetes-compute/gateway-credentials.md#revision-copy).

## Related

- [Source storage and delivery](../../flows/secret-storage-and-delivery.md)
- [Kubernetes Compute](kubernetes-compute.md)
