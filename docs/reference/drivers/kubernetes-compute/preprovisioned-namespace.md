# Preprovisioned Kubernetes Namespace

This page is part of the [Kubernetes Compute Driver](../kubernetes-compute.md) reference.

Use the Helm value `preprovisionedNamespace` when the controller cannot get
permission to create, list or delete Kubernetes namespaces. The operator
creates one tenant namespace, its RoleBindings and its OpenShell workspace
resources. The controller only reads and verifies that namespace, then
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
  in the bound namespace. [Check workspace reads](#check-the-workers-named-reads)
  before granting the ordinary worker role. Compute still applies its quota,
  limit range and NetworkPolicies there.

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
[Gateway routing](../../gateway-routing.md). Also add the OpenShell Sandbox
`gateway.operatorNamespaceLabels`.

Create every manifest in the OpenShell Sandbox
`gateway.operatorWorkspaceResources` and `gateway.networkPolicyResources`
in the namespace. Give each one the label
`app.kubernetes.io/managed-by: openclaw-enterprise`, the label
`openclaw.dev/namespace` and the annotation `openclaw.dev/namespace-id`, both
set to the Namespace ID. Their NetworkPolicies must use
`networking.k8s.io/v1` and declare a `spec`.

### Check the worker's named reads

If the workspace declares both objects below, check access **before** binding
the ordinary tenant-worker role or starting reconciliation. That role lacks
these reads. The workspace RoleBinding grants access to the Gateway, not the worker.

Stage the objects and the worker's read grants in the bound tenant; these two
checks need no `bind` or `escalate` grant. Confirm the tenant name and UID.
Use your installation's control-plane namespace and an operator context without
preset impersonation: `--as` does not clear inherited groups. The operator must
already be allowed to impersonate the worker ServiceAccount:

```bash
(
  worker="system:serviceaccount:${CONTROL_PLANE_NAMESPACE:?set the control-plane namespace}:openclaw-enterprise-worker"
  read_workspace() {
    kubectl --kubeconfig "${KUBECONFIG_FILE:?set the kubeconfig file}" \
      --context "${CONTEXT:?set the context}" --namespace "${TENANT_NAMESPACE:?set the bound tenant namespace}" \
      --as="$worker" get "$1.v1.rbac.authorization.k8s.io/openshell-workspace-sandbox" -o name
  }
  role=$(read_workspace roles) || exit 1
  binding=$(read_workspace rolebindings) || exit 1
  printf '%s\n' "$role" "$binding"
)
```

Continue only if both names print and the command succeeds. A forbidden `get`
naming the worker means it lacks that read. For `NotFound`, check the context,
tenant and object. An impersonation or discovery error leaves access unknown;
ask an authorized operator to check. Success does not verify contents or readiness.

### Check the OpenShell Gateway

Before starting reconciliation with label discovery, verify the OpenShell
Gateway's access separately from the OCE worker's named reads.
Set the variables below from the Gateway deployment and tenant binding.
Use a kubeconfig context without preset impersonation. Your operator must
already be allowed to impersonate that Gateway ServiceAccount.

```bash
(
  gateway="system:serviceaccount:${GATEWAY_NAMESPACE:?set the Gateway namespace}:${GATEWAY_SERVICE_ACCOUNT:?set the Gateway ServiceAccount}"
  k() {
    kubectl --kubeconfig "${KUBECONFIG_FILE:?set the kubeconfig file}" \
      --context "${CONTEXT:?set the context}" --as="$gateway" "$@"
  }
  uid=$(k get namespace "${TENANT_NAMESPACE:?set the verified tenant name}" -o jsonpath='{.metadata.uid}') || exit 1
  [ "$uid" = "${TENANT_UID:?set the verified tenant UID}" ] || { echo 'Tenant UID mismatch' >&2; exit 1; }
  k auth can-i list namespaces --all-namespaces &&
  k auth can-i watch namespaces --all-namespaces &&
  k auth can-i list sandboxes.agents.x-k8s.io --all-namespaces &&
  k auth can-i watch sandboxes.agents.x-k8s.io --all-namespaces &&
  k auth can-i create tokenreviews.authentication.k8s.io --all-namespaces
)
```

[Cluster-wide discovery](../openshell-sandbox.md#gateway-kubernetes-authority)
exposes Sandbox specs across tenants. The UID must match, and all five checks must print `yes`. Scope Namespace
`get` to the tenant name with `resourceNames`. The Gateway reads the UID on
Sandbox creation and restart and uses TokenReviews to authenticate Sandboxes.

A `no` means the Gateway lacks that permission. If impersonation or the
review itself fails, Gateway access is unknown. Stop and have an authorized
operator resolve either failure. These checks do not establish workload
admission or readiness.

## Runtime behavior

- Worker startup and the Configuration and Secret Drivers read the namespace by
  name and verify it, instead of listing namespaces.
- `ensureNamespace` never creates or patches the namespace. It refuses a
  NetworkPolicy that is not a Compute policy or a declared operator policy, or
  whose `spec` differs: `The sealed Namespace contains an undeclared or changed NetworkPolicy.`
- The OpenShell Sandbox Driver reads the namespace labels and each declared
  resource, and compares all fields except `metadata` and `status`. It applies
  nothing. A difference stops Namespace preparation with
  `Operator workspace resource does not match the OpenShell configuration.`
- Namespace cleanup removes the OpenShell Workspace and leaves the operator
  resources. Compute refuses Namespace deletion:
  `The operator retains the preprovisioned Namespace and owns its teardown.`
- Compute refuses `existingNamespace` placement and any other Namespace ID.

Both policy checks accept Kubernetes omitting an empty `ingress` or `egress`
list when `policyTypes` explicitly includes that direction. They still compare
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
