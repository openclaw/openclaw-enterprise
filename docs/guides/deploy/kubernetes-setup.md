---
tags: [human_verified]
# Backfilled from the verification tag recorded in a66a9cdfd.
last_verified: "2026-11-02"
---

# Set up OCE on Kubernetes

For development and evaluation, install OpenClaw Enterprise (OCE) with OpenShell on an existing cluster. [OpenShell production qualification is incomplete](../../reference/drivers/openshell-sandbox.md#remaining-qualification-work).
**[Managed Agent deployment is blocked](../../reference/drivers/credential-proxy.md#limits).**

## Before you start

<!-- GitHub uses this name. The expanded step supplies the matching ID on the site. -->

<a name="2-install-openshell-and-bootstrap-occ"></a>

[Preview all steps locally](../../local-preview.md#start-the-preview).

<Snippet file="../../snippets/kubernetes-prerequisites.md" />

Use separate pools (`oce-role=control`, `oce-role=agents`), encrypted RWO storage with `WaitForFirstConsumer`, and a fresh application database.

Install Agent Sandbox. Verify [kernel and isolation requirements](../../reference/drivers/openshell-sandbox.md#qualification-contract) and restricted tenant Pod Security. OCE sets no RuntimeClass or admission exemption.

## 1. Prepare the cluster and images

From the matching checkout, [select `CONTROLLER_IMAGE` and `RUNTIME_IMAGE`](published-images.md).

```bash
set -euo pipefail
set +x
umask 077
run_root=${XDG_STATE_HOME:-$HOME/.local/state}/oce
install -d -m 700 "$run_root"
RUN_DIR=$(mktemp -d "$run_root/kubernetes.XXXXXXXX")
source docs/snippets/openshell-quickstart/stage-session.sh
cp -R docs/snippets/openshell-quickstart/kubernetes "$RUN_DIR/kubernetes"
install -m 600 docs/snippets/openshell-quickstart/platform-kubernetes.sh "$RUN_DIR/platform.sh"
PLATFORM=kubernetes
RELEASE=oce
export PLATFORM_NS=oce-system
export CLUSTER_NAME='<lowercase cluster name>'
export STORAGE_CLASS='<encrypted RWO StorageClass>'
export KUBECONFIG="$RUN_DIR/kubeconfig"
export CONTEXT='<approved cluster context>'
# Use a private copy of the administrator-provided kubeconfig.
install -m 600 /secure/oce/kubeconfig "$KUBECONFIG"
kubectl --kubeconfig "$KUBECONFIG" config use-context "$CONTEXT"
kubectl --kubeconfig "$KUBECONFIG" --context "$CONTEXT" get nodes -L oce-role
kubectl --kubeconfig "$KUBECONFIG" --context "$CONTEXT" get storageclass "$STORAGE_CLASS"
```

| Input                                    | Value                                                                   |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| `OCE_CHART`                              | Matching absolute chart directory/archive.                              |
| `OPENSHELL_CHART`                        | Stock 0.1.11.                                                           |
| `SANDBOX_REGISTRY`, `SANDBOX_REPOSITORY` | Stock AMD64 Gateway, supervisor, and runtime image location.            |
| `ENVOY_IMAGE`                            | Qualified immutable proxy image.                                        |
| `ADMIN_EMAIL`                            | Owner’s email.                                                          |
| `DATABASE_CIDRS`, `API_CIDRS`            | Approved IPv4 JSON arrays, including API Service VIP and endpoint /32s. |
| `CHANNEL_EXCLUDED_CIDRS`                 | JSON array of Pod, Service and node CIDRs, including public node IPs.   |

Use Codex 0.164.0. [Recover an existing OpenShell Gateway](eks-openshell-setup.md#openshell-gateway-upgrade-recovery) if needed.

Create `oce-system` and allow system Pod DNS, control, and Service VIP traffic before rollout. Set up the GatewayClass:

```bash
class_json=$(kubectl --kubeconfig "$KUBECONFIG" --context "$CONTEXT" get gatewayclass eg --ignore-not-found -o json)
if [[ -z $class_json ]]; then
  kubectl --kubeconfig "$KUBECONFIG" --context "$CONTEXT" create -f - <<'YAML'
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: eg
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
YAML
fi
kubectl --kubeconfig "$KUBECONFIG" --context "$CONTEXT" get gatewayclass eg -o json |
  jq -e '.spec.controllerName=="gateway.envoyproxy.io/gatewayclass-controller"'
kubectl --kubeconfig "$KUBECONFIG" --context "$CONTEXT" wait gatewayclass/eg --for=condition=Accepted --timeout=3m
```

<Snippet file="../../snippets/openshell-quickstart/cluster-installation.md" />

## 4. Prepare the operator session

In the same shell, [deploy your first Agent](deploy-first-agent.md).

[Delete the Agent](quickstart-delete-agent.md) before [installation cleanup](kubernetes-cleanup.md).
