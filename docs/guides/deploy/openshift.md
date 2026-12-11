---
tags: [human_verified]
last_verified: "2026-11-18"
---

# Prepare OCE for OpenShift

Use this page to select Pod identity and configure OpenShift networking before
the shared [Kubernetes control plane installation](production-installation.md).
Start with [cluster, storage, and network preparation](kubernetes.md).

## Requirements

- The shared [Kubernetes requirements](production-installation.md#requirements).
- The `oc` CLI, an explicitly selected cluster context, and access to inspect DNS Pods and Kubernetes API endpoints.

## Let OpenShift assign Pod identity

Set `controlPlane.podIdentity: admission` in the
[installation profile input](installation-profiles.md). If you prepare the files
separately, set `controlPlane.podIdentity: admission` in the Helm values and
[`drivers.compute.configuration.podIdentity: admission`](../../reference/drivers/kubernetes-compute/configuration.md#pod-identity)
in the Installation YAML.

Use an OpenShift project whose ServiceAccounts can use the stock `restricted-v2`
Security Context Constraint (SCC). OCE does not create an SCC or grant SCC use.
Keep the Helm Pod-log collector disabled and do not set `runtime.codexSeccompProfile`
for Kubernetes Compute. Start with new Agent state: changing the admitted UID
does not change the owner of existing state.

After installation, inspect each initialization, API, and worker Pod. Verify
that `metadata.annotations["openshift.io/scc"]` is `restricted-v2` and the admitted
UID is in the project's allocated range. Repeat the check for the Gateway and,
if present, the Harness when you deploy an Agent. Admission alone does not
verify volume access or model execution. Dedicated Codex also needs private
routing and a working Codex sandbox. The tested OpenShift node's `RuntimeDefault`
allowed startup but blocked the sandbox from creating a namespace for a turn.
See [qualification](../../testing/openshift-restricted-v2.md). This mode does
not qualify workloads owned by the OpenShell or Strands Box Sandbox Drivers.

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
