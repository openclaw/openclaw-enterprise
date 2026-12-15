---
tags: [human_verified]
last_verified: "2026-11-29"
---

# Prepare OCE for OpenShift

Prepare OpenShift networking before the shared
[Kubernetes control plane installation](production-installation.md).
Start with [cluster, storage, and network preparation](kubernetes.md). After
installation, use the [Agent SCC procedure](#authorize-agent-runtime-pods) if
OpenShift denies an Agent Pod because its requested user or group ID is outside
the namespace's allocated range.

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
List the API server endpoints in the cluster you selected during preparation.

```sh
oc --kubeconfig "${KUBECONFIG_FILE:?Set KUBECONFIG_FILE}" \
  --context "${CONTEXT:?Set CONTEXT}" \
  -n default get endpoints kubernetes -o json
```

Use the JSON output because the default table can hide addresses. In each
entry in `subsets`, read the ready addresses from `addresses[].ip` and the API
server port from `ports[].port`. If the endpoint list is marked as truncated,
get the complete list from your cluster administrator.

In Helm, set `cluster.cidrs` to one IPv4 `/32` per address and `cluster.port`
to the API server port. In a profile input, set `controlPlane.clusterCidrs`
and `controlPlane.clusterPort`.

## Continue installation

Save the DNS selectors and API endpoint settings in your profile input or
protected Helm values. Continue with [control plane installation](production-installation.md)
in the same operator shell.

If the installation runs an initialization Job, check DNS from its Pod while the
Job runs. Check the API, worker and enabled supporting workloads as they start.
For each workload, verify that DNS resolution works over UDP and TCP.
The chart allows unrestricted egress from the API and worker Pods.
For workloads whose policies restrict DNS to the selected Pods, confirm
that DNS traffic to a Pod outside the configured DNS selectors is denied.

## Authorize Agent runtime Pods

Use this procedure after OCC is installed, the tenant Namespace is ready, and
the affected Agent has had a [deployment attempt](production-agents.md#prepare-transport-credentials-and-deploy).
It covers Kubernetes Compute Deployments in one tenant namespace on a
single-cluster installation. Keep `KUBECONFIG_FILE`, `CONTEXT`, and
`TENANT_NAMESPACE` from [Namespace preparation](production-agents.md#prepare-each-namespace).
Use the exact `AGENT_ID` returned by OCC for the affected Agent.

Kubernetes Compute sets `runAsUser: 1000` and `runAsGroup: 1000` on Agent runtime
Pods. Pods with a private home also request `fsGroup: 1000`. OpenShift's default
restricted SCC assigns IDs from the Kubernetes namespace's allocated ranges.
An SCC that permits the requested IDs must be authorized for each affected
workload ServiceAccount when those IDs are outside the allocated ranges.

OCE creates Compute-owned ServiceAccounts without SCC grants. A failed Pod
admission can leave its Deployment and ServiceAccount in place. List Deployments
for the exact Agent ID, even when no Pod exists:

```bash
: "${KUBECONFIG_FILE:?}" "${CONTEXT:?}" "${TENANT_NAMESPACE:?}" "${AGENT_ID:?}"
oc --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n "$TENANT_NAMESPACE" \
  get deployments -l "openclaw.dev/agent=$AGENT_ID" \
  -o custom-columns='DEPLOYMENT:.metadata.name,SERVICE_ACCOUNT:.spec.template.spec.serviceAccountName'
```

If no Deployment matches, inspect the Agent deployment status and worker logs
before granting SCC use. For embedded execution, Compute uses one runtime
account. For Compute-owned dedicated execution, Gateway and Harness have
separate accounts; grant each distinct account in the output.

A Sandbox Driver can own the Harness Pod instead of a Compute Deployment. For
an OpenShell-managed Harness, follow the provider's
[Kubernetes admission requirements](../../reference/drivers/openshell-sandbox.md#kubernetes-and-admission-requirements).
The experimental two-cluster profile places dedicated Gateway and Harness
workloads in separate namespaces on the control and execution clusters. This
procedure does not cover that profile. The control-plane initialization Job has its own
ServiceAccount; an SCC denial for that Job must be resolved during installation.

Use a cluster-approved SCC that permits only the security context the OCE
runtime needs. Do not grant `anyuid` or `privileged` for this purpose. SCC
`use` is an elevated permission; an authorized OpenShift administrator must
grant it with a namespace-scoped RoleBinding, as described in the OpenShift
[SCC RBAC guide](https://docs.redhat.com/en/documentation/openshift_container_platform/4.22/observability/authentication_and_authorization/external-auth#role-based-access-to-security-context-constraints).

Set `AGENT_SCC` to the approved SCC and `AGENT_SERVICE_ACCOUNT` to one distinct
account from the selected Deployments. Run both commands for each account:

```bash
: "${AGENT_SCC:?}" "${AGENT_SERVICE_ACCOUNT:?}"
oc --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n "$TENANT_NAMESPACE" \
  adm policy add-scc-to-user "$AGENT_SCC" -z "$AGENT_SERVICE_ACCOUNT"

oc --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" auth can-i \
  use "scc/$AGENT_SCC" \
  --as="system:serviceaccount:$TENANT_NAMESPACE:$AGENT_SERVICE_ACCOUNT" \
  -n "$TENANT_NAMESPACE"
```

Keep `-n "$TENANT_NAMESPACE"` on the grant command so OpenShift creates a
namespace-scoped RoleBinding for that ServiceAccount. Assigning a ServiceAccount
directly in the SCC's `users` list has cluster-wide scope. Confirm each
authorization check prints `yes`. Then check the Agent deployment status and
follow its error message. If a new revision is required, use
[Update and deploy](../topics/agent-revisions.md#update-and-deploy).

A newly created Agent has different accounts and needs its own grants. If this
per-Agent operator step is unsuitable, a separately reviewed mechanism must
delegate the narrow permission; the Controller worker must not gain general
RoleBinding creation or escalation rights (see the Kubernetes Compute
[RBAC boundary](../../reference/drivers/kubernetes-compute.md#requirements)).
