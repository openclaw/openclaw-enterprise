---
tags: [human_verified]
last_verified: "2026-12-02"
---

# Prepare OCE for OpenShift

Use this page for OpenShift-specific steps before the shared
[Kubernetes control plane installation](production-installation.md).
Start with [cluster, storage, and network preparation](kubernetes.md).

## Requirements

- The shared [Kubernetes requirements](production-installation.md#requirements).
- The `oc` CLI, an explicitly selected cluster context, and access to inspect DNS Pods and Kubernetes API endpoints.
- Permission to grant security context constraints to service accounts.

## Grant security context constraints

OpenShift admits Pods through security context constraints. The default
`restricted-v2` constraint assigns each Pod a UID from its namespace range,
but the OCE images run as fixed UIDs outside that range: the OCC control plane
and the OpenShell Gateway run as 1000, the OpenShell supervisor as 65534,
OpenShell sandbox Pods as 10001, Envoy Gateway as 65532, and PostgreSQL as 999.
Grant the `nonroot-v2` constraint to the service accounts in each namespace
before you install into it:

```bash
oc adm policy add-scc-to-group nonroot-v2 system:serviceaccounts:envoy-gateway-system
oc adm policy add-scc-to-group nonroot-v2 system:serviceaccounts:oce-system
oc adm policy add-scc-to-group nonroot-v2 system:serviceaccounts:oce-db
```

Grant the same constraint in each tenant namespace that Compute creates before
you deploy the first Agent in it.

Grant the `envoy-gateway-system` constraint before you install Envoy Gateway.
The chart's pre-install certificate Job runs as UID 65532; without the grant,
that Job blocks and Helm times out.

## Install Envoy Gateway

Install the [routing prerequisites](workspace-routing.md#requirements). The
OpenShift ingress operator owns the Gateway API CRDs and rejects changes to
them, so install the Envoy Gateway chart without its CRDs:

```bash
helm install eg oci://docker.io/envoyproxy/gateway-helm --version v1.6.7 \
  -n envoy-gateway-system --create-namespace --skip-crds --wait
```

Pull the chart and apply the CRDs that `--skip-crds` omitted. Apply the
`envoyproxies.gateway.envoyproxy.io` CRD with `--server-side`; it is too
large for the last-applied annotation:

```bash
helm pull oci://docker.io/envoyproxy/gateway-helm --version v1.6.7 -d /tmp/eg-chart
tar -xzf /tmp/eg-chart/gateway-helm-v1.6.7.tgz -C /tmp/eg-chart
for f in /tmp/eg-chart/gateway-helm/crds/generated/*.yaml; do
  oc apply --server-side -f "$f"
done
```

The chart does not create its GatewayClass when installed with `--skip-crds`.
Create it and wait until it is Accepted:

```bash
oc create -f - <<'YAML'
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: eg
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
YAML
oc wait gatewayclass/eg --for=condition=Accepted --timeout=3m
```

## Configure DNS and API access

On OpenShift, select the actual DNS backend namespace and Pod labels; the
[Helm DNS grants](../../reference/settings/production.md#required-production-controller-environment)
permit both Service and backend ports. Helm merges `dns.podLabels` into the chart
default `k8s-app: kube-dns`. Profile rendering removes that default for you. In
hand-written values, set `dns.podLabels.k8s-app: null` when the DNS Pods lack that
label.

The quickstart reads `CLUSTER_DOMAIN` from the `kube-system` CoreDNS ConfigMap.
OpenShift has no such ConfigMap. Read the in-cluster domain from the search line
of any Pod's `/etc/resolv.conf`; the default is `cluster.local`.

The quickstart's initialization Job policy selects `kube-system` `kube-dns` on
port 53. On OpenShift, select the `openshift-dns` `dns-default` Service and its
backend Pods on UDP and TCP 53 and 5353. OVN-Kubernetes applies egress policy
after DNAT, so a rule that admits only the Service VIP does not match the
backend Pods.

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
