# Preprovisioned Kubernetes Namespace

This page is part of the [Kubernetes Compute Driver](../kubernetes-compute.md) reference.

Use the Helm value `preprovisionedNamespace` when the controller cannot get
permission to create, list or delete Kubernetes namespaces. The operator
creates one tenant namespace and its RoleBindings. The controller reads and
verifies that namespace, then
reconciles its own resources in it. The chart describes this profile as a
closed single-cluster OpenShell canary.

## Set the value

Bind one existing OCE Namespace ID and the Kubernetes UID of the namespace
that you created:

```yaml
preprovisionedNamespace:
  namespaceId: ns_example
  uid: 0f4c2a9e-6b1d-4c3e-9a7f-2d5e8b1c4a60
```

The chart accepts exactly these two fields. The Namespace ID must match
`^ns_[a-zA-Z0-9_-]{1,60}$`, and the UID must be a lowercase UUID.
Set the following Helm values for this profile.

- `executionCluster.enabled: false`
- `gatewayRouting.enabled: true` with `gatewayRouting.serviceType: ClusterIP`
- `auth.passwordSignIn: all`
- `auth.google.enabled: false`, `auth.oidc.enabled: false`, and
  `agentNativeAdmin.enabled: false`

Remove the retired `egressAuthority` and `openshellGit` keys from the Helm values.
The chart rejects either key even when disabled.

In the Installation configuration, select a TokenService under
`drivers.token_service` and use the bundled Kubernetes Compute, Configuration,
and OpenShell Sandbox Drivers. Omit `gatewayRouting` and `executionCluster` from
Compute. Helm supplies routing at startup. Configure a fixed HTTPS endpoint on
the [OpenShell Backend](../../backends.md#openshell-gateway) with `auth.mode` set
to `mtls` or `bearerTokenFile`. Select a compatible
[Credential Proxy](../credential-proxy.md#configuration) when the Agents use
staged credential delivery. Namespace binding can start without a Proxy.

Helm passes the binding to the API and worker as the JSON environment variable
`OCC_PREPROVISIONED_NAMESPACE`. The controller checks the Installation
configuration at startup.

## What the chart changes

- **No initialization Job.** The chart renders no migration, bootstrap or
  upgrade check Job, on install or upgrade. The database must already be
  migrated for this release and the Installation bootstrapped.
- **Named Namespace read only.** The API and worker ClusterRoles grant `get` on
  one namespace, `oce-` plus the first 15 hexadecimal characters of
  SHA-256(`namespaceId`). They grant no namespace `list`, `create`, `patch` or
  `delete`.
- **Tenant access is unchanged.** Grant the worker and API
  [tenant RoleBindings](../../../guides/deploy/production-agents.md#grant-tenant-rolebindings)
  in the bound namespace. Compute still applies its quota, limit range and
  NetworkPolicies there.

## Prepare the namespace

Create the namespace with the derived name. Compute refuses it unless it is
`Active`, not terminating, has the bound UID, and carries:

| Kind       | Key                                                        | Value                                                                          |
| ---------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Annotation | `openclaw.dev/namespace-lifecycle`                         | `preprovisioned`                                                               |
| Annotation | `openclaw.dev/namespace-id`                                | the Namespace ID                                                               |
| Label      | `app.kubernetes.io/managed-by`                             | `openclaw-enterprise`                                                          |
| Label      | `openclaw.dev/namespace`, `openclaw.dev/gateway-namespace` | the Namespace ID                                                               |
| Label      | `openclaw-enterprise.io/gateway`                           | first 12 hexadecimal characters of SHA-256(`<gatewayNamespace>/<gatewayName>`) |
| Label      | `pod-security.kubernetes.io/enforce`                       | `restricted`                                                                   |
| Label      | `pod-security.kubernetes.io/audit`                         | `restricted`                                                                   |
| Label      | `pod-security.kubernetes.io/warn`                          | `restricted`                                                                   |

The gateway label is the selector of the Gateway's `https` listener; see
[Gateway routing](../../gateway-routing.md). Do not add OpenShell Workspace
manifests to the OCE tenant namespace. OpenShell owns its separate Harness
namespace; see [managed execution](../kubernetes-openshell-compute.md).

<a id="check-the-workers-named-reads"></a>

### Check the OpenShell Gateway

The worker does not need access to OpenShell-owned workload resources. Configure
supervisor access to the Gateway and Envoy as described in
[managed execution](../kubernetes-openshell-compute.md#configure-managed-execution).
Review the [Gateway's separate Kubernetes authority](../openshell-sandbox.md#gateway-kubernetes-authority)
before installing it.

## Runtime behavior

- The Worker and Configuration Driver read and verify the namespace by name.
  The [Secret Driver](../secret.md), when selected, uses a separate private namespace.
- `ensureNamespace` never creates or patches the namespace. It refuses a
  NetworkPolicy that Compute does not declare or whose `spec` differs:
  `The sealed Namespace contains an undeclared or changed NetworkPolicy.`
- The Sandbox Driver ensures the Workspace through the OpenShell API. It does
  not reconcile Workspace manifests in the OCE tenant namespace.
- Namespace cleanup removes the OpenShell Workspace and leaves the operator
  resources. Compute refuses Namespace deletion:
  `The operator retains the preprovisioned Namespace and owns its teardown.`
- Compute refuses `existingNamespace` placement and any other Namespace ID.

The policy check accepts Kubernetes omitting an empty `ingress` or `egress`
list when `policyTypes` explicitly includes that direction. It still compares
policy types, selectors, nonempty rules and all other spec fields. An empty
rule object (`[{}]`) allows traffic and is never equivalent to an empty list.

Namespace mismatches report `KUBERNETES_OWNERSHIP_CONFLICT`, for example
`Preprovisioned Kubernetes Namespace identity, ownership, gateway membership,
Pod Security or lifecycle does not match the Installation.` Fix the namespace or
the binding; the controller does not repair it.

## Related

- [Networking and isolation](networking-and-isolation.md#namespaces-and-isolation)
- [OpenShell Sandbox Driver](../openshell-sandbox.md)
- [Production controller settings](../../settings/production.md)
