---
tags: [human_verified]
last_verified: "2026-11-29"
---

# Prepare OCE for OpenShift

Use this page for OpenShift-specific networking before the shared
[Kubernetes control plane installation](production-installation.md).
Start with [cluster, storage, and network preparation](kubernetes.md).

## Requirements

- The shared [Kubernetes requirements](production-installation.md#requirements).
- The `oc` CLI, an explicitly selected cluster context, and access to inspect DNS Pods and Kubernetes API endpoints.

## Configure DNS and API access

On OpenShift, select the actual DNS backend namespace and Pod labels; the
[Helm DNS grants](../../reference/settings/production.md#required-production-controller-environment)
permit both Service and backend ports. Helm merges `dns.podLabels` into the chart
default `k8s-app: kube-dns`. Profile rendering removes that default for you. In
hand-written values, set `dns.podLabels.k8s-app: null` when the DNS Pods lack that
label.

On OpenShift with OVN-Kubernetes, the CNI applies egress policy after the
`kubernetes` Service translates port 443 to the API server port, usually 6443.
Set Helm `cluster.cidrs` to the API server endpoint IPs and `cluster.port` to
that port so initialization can reach the API. In a profile input, set
`controlPlane.clusterCidrs` and `controlPlane.clusterPort`. API and worker Pods
have unrestricted egress. List the endpoints with
`oc get endpoints kubernetes -n default`.

## Authorize Agent runtime Pods

Kubernetes Compute currently sets `runAsUser: 1000` and `runAsGroup: 1000` on
Agent runtime Pods. Pods with a private home also request `fsGroup: 1000`.
OpenShift's default restricted SCC assigns IDs from the Kubernetes namespace's
allocated ranges, so it cannot admit explicit IDs outside those ranges unless
another SCC that permits them is authorized for the workload ServiceAccount.

Use a cluster-approved SCC that permits only the security context the OCE
runtime needs. Do not grant `anyuid` or `privileged` for this purpose. SCC
`use` is an elevated permission; an authorized OpenShift administrator must
grant it with a namespace-scoped RoleBinding, as described in the OpenShift
[SCC RBAC guide](https://docs.redhat.com/en/documentation/openshift_container_platform/4.22/observability/authentication_and_authorization/external-auth#role-based-access-to-security-context-constraints).
OCE creates its Agent runtime ServiceAccounts but does not grant SCC permissions
to them. The grant is scoped to the ServiceAccount, so repeat it for each Agent
runtime ServiceAccount. Embedded execution uses one account; dedicated execution
uses separate Gateway and Harness accounts.

After the first deployment attempt creates the Agent Deployments, list their
ServiceAccounts and identify every Deployment for the Agent. A Pod admission
failure can leave a Deployment and ServiceAccount without a Pod:

```bash
oc -n "$TENANT_NAMESPACE" get deployments \
  -o custom-columns='DEPLOYMENT:.metadata.name,SERVICE_ACCOUNT:.spec.template.spec.serviceAccountName'
```

Set `AGENT_SCC` to the name of the approved SCC and `AGENT_SERVICE_ACCOUNT`
to one of the listed accounts. Run the following for each Gateway or Harness
account used by the Agent:

```bash
oc -n "$TENANT_NAMESPACE" adm policy add-scc-to-user \
  "$AGENT_SCC" -z "$AGENT_SERVICE_ACCOUNT"

oc auth can-i "use scc/$AGENT_SCC" \
  --as="system:serviceaccount:$TENANT_NAMESPACE:$AGENT_SERVICE_ACCOUNT" \
  -n "$TENANT_NAMESPACE"
```

Keep `-n "$TENANT_NAMESPACE"` on the grant command so OpenShift creates a
namespace-scoped RoleBinding for that ServiceAccount. Assigning a ServiceAccount
directly in the SCC's `users` list has cluster-wide scope.

Confirm the authorization check prints `yes`, then retry the failed deployment
or deploy a new Agent revision through the normal OCC workflow.
The binding applies only to the selected ServiceAccount. A newly created Agent
has a different account and needs its own grant. If this per-Agent operator
step is unsuitable, the installation needs a separately reviewed mechanism to
delegate this narrowly scoped permission; the Controller worker must not gain
general RoleBinding creation or escalation rights (see the Kubernetes Compute
[RBAC boundary](../../reference/drivers/kubernetes-compute.md#requirements)).

## Continue installation

Save the DNS selectors and API endpoint settings in your profile input or
protected Helm values. Continue with [control plane installation](production-installation.md)
in the same operator shell.

If the installation runs an initialization Job, check DNS from its Pod while the
Job runs. Check the API, worker and enabled supporting workloads as they start.
For each workload, verify that DNS resolution works over UDP and TCP. Confirm
that DNS traffic to a Pod outside the configured DNS selectors is denied.
