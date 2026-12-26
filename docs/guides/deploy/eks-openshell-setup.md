---
tags: [human_verified]
# Backfilled from the verification tag recorded in a66a9cdfd.
last_verified: "2026-11-02"
---

# Set up OCE on Amazon EKS

Prepare Amazon Elastic Kubernetes Service (EKS) for OpenClaw Enterprise (OCE). Start in the matching OCE checkout on the operator’s laptop. Use Bash, AWS CLI, version-compatible kubectl, Helm, OpenSSL, jq, Node.js satisfying `engines.node` in the selected release checkout's `package.json`, Python 3, yq v4, PostgreSQL client tools and the [OCC CLI](../cli.md). Image selection needs Git and Docker; builds also need Buildx. Select compatible source, chart and image revisions.

For laptop evaluation, use this quickstart. For shared HTTPS, use the [custom Helm path](aws.md#give-a-team-shared-https-access).
[OpenShell production qualification remains incomplete](../../reference/drivers/openshell-sandbox.md#remaining-qualification-work).

After preparation, [install OCE](eks-openshell-installation.md) in the same protected Bash session. Then [deploy your first Agent](deploy-first-agent.md). Git and plugins are optional.

## Before you start

Check credential policy before provisioning resources. The EKS kubeconfig below
uses the AWS CLI as a credential plugin. For both prerequisite commands, follow
the [credential owner's policy](prerequisite-diagnosis.md#keep-the-credential-plugin-policy-in-force).
If the policy cannot be used, obtain the inventory through the infrastructure workflow.

### Prepare AWS infrastructure

Use your reviewed AWS infrastructure workflow. For a new cluster, [choose the installation path before using Terraform](aws.md). The OCE chart does not create the EKS cluster, VPC, IAM roles, database or storage add-ons.

Use an authorized AWS account and role. The Kubernetes operator needs permission to create namespaces, RBAC, Secrets and storage claims; Kubernetes access does not replace OCC IAM grants.

Choose a cluster whose workloads can trust the OpenShell Gateway with its
[cluster-wide Kubernetes authority](../../reference/drivers/openshell-sandbox.md#gateway-kubernetes-authority).
Namespace selectors do not restrict that authority. Use a dedicated evaluation
cluster when other tenants must remain outside this trust boundary.

- An IPv4 EKS cluster running Kubernetes 1.35 or later, with private worker subnets and an API reachable by the operator and controller Pods. [IPv4 policies do not apply to IPv6 clusters](https://docs.aws.amazon.com/eks/latest/userguide/cni-network-policy.html). Check [egress scope and Service ports](eks-openshell-installation.md#check-network-policy-coverage) before choosing this setup.
- Separate EC2 managed node groups labeled `oce-role=control` and `oce-role=agents`. OCC and Agent Gateways use the control group; Codex workloads use the Agent group. Reserve capacity for volume reattachment in each volume’s availability zone. Verify the [Codex node requirements](../../reference/drivers/kubernetes-compute.md#requirements), including the reviewed seccomp profile on replacement nodes. The EKS-managed Kubernetes control plane is separate from OCC’s Pods.
- NetworkPolicy enforcement, encrypted EBS storage and narrowly scoped IAM permissions for their add-ons, as described below.
- Private PostgreSQL with separate application and migrator roles. Permit traffic only from intended clients, using the security group of the actual source interface.
- Image registries reachable by every eligible node. Authorize builder pushes and node pulls separately. Provide approved NAT or endpoint access for image pulls and model requests. AWS IAM access does not grant model access.

The prior validated configuration used EKS 1.36, AL2023, kernel 6.18, VPC CNI 1.22.4, EBS CSI 1.67.2 and PostgreSQL 18.6. These are prior runtime results, not verification of this rewritten procedure. Check versions and NAT capacity in your selected region.

### Configure network enforcement and storage

Enable Amazon VPC CNI NetworkPolicy support with `NETWORK_POLICY_ENFORCING_MODE=strict` in the managed add-on configuration. Strict mode denies traffic while policies initialize. Prepare DNS and system-service policies first, then verify allowed and denied paths using [AWS’s setup procedure](https://docs.aws.amazon.com/eks/latest/userguide/cni-network-policy-configure.html).

[Enforcement can be unreliable for standalone Pods without controller ownership](https://docs.aws.amazon.com/eks/latest/userguide/cni-network-policy.html). Use controller-owned Jobs for temporary maintenance and upgrade clients that mount database or recovery credentials; matching policy labels alone is insufficient. See [sign-in maintenance](auth-maintenance.md#run-the-command). The installer creates the bootstrap Secret unless you choose [existing-Secret mode](production-installation.md#choose-bootstrap-credential-preparation).

Install the [EBS CSI driver](https://docs.aws.amazon.com/eks/latest/userguide/ebs-csi.html). Allow its controller to reach Kubernetes, DNS and regional EC2, STS and credential endpoints. The node plugin needs Kubernetes and DNS when instance metadata is unavailable. Keep workload access to instance metadata disabled. Require ready CSI Pods and topology labels on every eligible node before creating claims.

Create encrypted `encrypted-gp3` RWO filesystem storage with `WaitForFirstConsumer` for Gateway claims. Also [prepare workspace storage](workspace-storage.md#prepare-workspace-storage) with delayed binding where supported and topology compatible with eligible Harness nodes. OpenShell selects workspace storage through `server.workspaceStorageClass`; ordinary Kubernetes Compute requires a compatible cluster default for dynamic workspace provisioning. Review other workloads before changing that default. Keep eligible capacity in each volume’s availability zone. Replacement requires downtime; validate failover and node fencing separately. See the [storage contract](../../reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage).

Before binding a PersistentVolume to an existing EBS volume, check the
[tag conditions of the CSI controller's selected IAM policy](https://docs.aws.amazon.com/eks/latest/best-practices/identity-and-access-management.html#iam-permissions-recommendations-when-using-the-amazon-ebs-csi-driver)
for both the volume and the target node. For
`AmazonEBSCSIDriverEKSClusterScopedPolicy`, the volume's
`ebs.csi.aws.com/cluster-name` tag must match the principal's `eks-cluster-name`
tag. For `AmazonEBSCSIDriverPolicyV2`, a new manually created volume needs
`ebs.csi.aws.com/cluster=true`.

A `Bound` claim confirms PV binding. For attachment timeouts, match the
`VolumeAttachment` to the PV and node. If the attachment status or Pod events
only show a timeout, check the leader EBS CSI controller's `ebs-plugin` logs
for the volume and time of the failed attach.

### Enable Console workspace files

Private gateway routing is enabled by default. Before installing or reusing the controllers, check the [routing requirements and Envoy Gateway security advisory](workspace-routing.md#requirements). Prepare the controllers, CRDs, GatewayClass and service-key Secret separately before installing OCC.

To add Slack, also [prepare managed channel egress](channel-egress.md) before
installing OCC. It needs EnvoyPatchPolicy support and matching Helm and
Installation settings with actual Pod, Service, and node address exclusions.
Helm defaults channel egress on; it does not install the Envoy controller or
CRDs. The channel fleet is separate from private workspace routing.

Install cert-manager, Gateway API, Envoy Gateway and the matching Agent Sandbox controller on the control pool. Before rollout, prepare policies for controllers and certificate Jobs: DNS and API Service VIPs, API EndpointSlice addresses, API-server admission to webhooks and Envoy data-plane access to xDS. Match installed labels and ports on both sides. Include all private EKS control-plane interface addresses for webhook callers; one Service endpoint or public DNS answer may omit them. Require ready controllers before installing OCE.

The templates below enable private Envoy routing with a `ClusterIP` Service and a separate routing key. OCC checks Agent permissions; the browser connects to OCC’s HTTPS origin. The deployment helpers verify actual Envoy peers and apply Agent network policies. Preserve certificate/hostname verification, exact proxy CIDRs and the fixed native identity’s `operator.admin` grant. Keep model and channel credentials separate from routing credentials. See [private routing](workspace-routing.md#configure-private-routing) for the configuration contract and [existing-resource preparation](workspace-routing.md#enable-routing-for-existing-namespaces-and-agents) when updating an existing installation.

Use an OpenShell-compatible kernel and restricted tenant Pod Security. Keep Agent placement on the intended node group through cluster/provider configuration; OCE does not select a RuntimeClass or configure a PSA exemption. Check Landlock, seccomp and no-new-privileges before enrolling credentials. NAT alone does not provide managed channel egress.

## 1. Prepare the cluster and images

### Select the cluster

```bash
set -euo pipefail
set +x
umask 077
export AWS_REGION='<aws-region>'
export EKS_CLUSTER='<lowercase cluster name>'
run_root=${XDG_STATE_HOME:-$HOME/.local/state}/oce
install -d -m 700 "$run_root"
RUN_DIR=$(mktemp -d "$run_root/eks.XXXXXXXX")
source docs/snippets/openshell-quickstart/stage-session.sh
cp -R docs/snippets/openshell-quickstart/kubernetes "$RUN_DIR/kubernetes"
PLATFORM=eks
CLUSTER_NAME="${EKS_CLUSTER:?Set the target cluster name}"
STORAGE_CLASS=encrypted-gp3
export CLUSTER_NAME STORAGE_CLASS
printf 'Keep this session directory: %s\n' "$RUN_DIR"
export KUBECONFIG="$RUN_DIR/kubeconfig"
export PLATFORM_NS=oce-system
RELEASE=oce
export CONTEXT="oce-${EKS_CLUSTER:?Set the target cluster name}"
[[ $EKS_CLUSTER =~ ^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$ ]] || { echo "Use a lowercase DNS-label cluster name" >&2; exit 1; }
aws sts get-caller-identity --query '[Account,Arn]'
aws eks update-kubeconfig --name "$EKS_CLUSTER" --region "${AWS_REGION:?}" \
  --alias "$CONTEXT" --kubeconfig "$KUBECONFIG"
```

For a private-only API, connect from the VPC or a connected network. If needed, prepare [private EKS access](eks-private-access.md#open-a-tunnel) with this kubeconfig before continuing.

```bash
kubectl version
kubectl get nodes -L oce-role
kubectl get storageclass encrypted-gp3
```

If either node group lacks Ready workers, ask the infrastructure owner to inspect
that group's health issues and provisioning events using
[AWS's node troubleshooting guide](https://docs.aws.amazon.com/eks/latest/userguide/troubleshooting.html).
An offered instance type does not guarantee launch capacity:
[`InsufficientInstanceCapacity`](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/troubleshooting-launch.html#troubleshooting-launch-capacity)
means AWS cannot currently fulfill the launch. Keep retries and rollback in the
owning infrastructure workflow. After a failed replacement, verify the previous
group's health, template and scaling, and cleanup of attempted resources before
retrying. Preserve the volume-zone constraints above.

Confirm the account and role, then test Kubernetes TLS from the operator host. Successive connections through shared NAT can use different public IP addresses. For a public API allowlist change, authorize only the exact stable egress addresses or CIDRs listed for that host in the authoritative NAT inventory. A single observed IP address cannot establish or justify a broader prefix. Preserve existing allowlist entries, public and private endpoint settings, and AWS and Kubernetes authentication.

### Refresh API network policies after the node groups join

After both node groups are ready, set `EKS_CLUSTER_ARN` from your infrastructure
outputs. Follow the [credential and permissions requirements](prerequisite-diagnosis.md#collect-eks-addresses).
Set `POLICY_FILE` to the absolute path of the
[approved plugin policy](prerequisite-diagnosis.md#keep-the-credential-plugin-policy-in-force). Refresh
the addresses before installing or upgrading OCC, or after webhook timeouts.

```bash
inventory=$(KUBERC="$POLICY_FILE" TMPDIR="$RUN_DIR" \
  node scripts/diagnose-kubernetes-prerequisites.ts --require-kuberc \
  --inventory-eks "${EKS_CLUSTER_ARN:?Set the intended EKS cluster ARN}" \
  --kubeconfig "$KUBECONFIG" --context "$CONTEXT")
API_CIDRS=$(jq -ce '.apiCidrs' <<<"$inventory")
webhook_cidrs=$(jq -ce '.eks.webhookCidrs' <<<"$inventory")
export API_CIDRS
printf 'API egress: %s\nWebhook ingress: %s\n' "$API_CIDRS" "$webhook_cidrs"
```

A failed read or target mismatch produces no CIDRs.

Update and apply the affected prerequisite NetworkPolicies through the infrastructure workflow. Use the API CIDRs for clients that need Kubernetes API egress, including controllers, certificate Jobs and storage components. Allow the verified control-plane interface CIDRs to reach every installed prerequisite webhook, including the AWS Load Balancer Controller when used. Match each webhook's actual port and Pod labels.

Run the inventory command above again after applying the policies. Compare
both address sets with the peers you allowed. If either set changed, review
the new inventory, update the affected policies and check again.

Before changing OCC workloads, verify real API-server admission through every installed prerequisite webhook using its owning infrastructure procedure. Controller readiness alone does not prove webhook connectivity. For cert-manager, also confirm that a certificate request produces a Ready certificate under strict NetworkPolicy. The production upgrade command checks server-side admission for rendered Certificates before stopping the controllers.

For a new installation, the EKS template uses `API_CIDRS` for Helm
`cluster.cidrs`. If you use an installation profile, set
`controlPlane.clusterCidrs` to the same list.

For an installed release, [check the live release](production-installation-changes.md#check-the-live-release)
first. Compare `API_CIDRS` with `cluster.cidrs` from
`helm get values oce --revision N --output yaml`, using the deployed revision
number for `N`. Save those values and your local `values.yaml` in separate
owner-only files.

If the addresses differ, schedule maintenance. Change only `cluster.cidrs`
in a copy of the full deployed values. [Check the proposed images](production-installation-changes.md#check-the-proposed-images)
with that copy. Use the same copy, installed chart, release, namespace and
context for the [`helm upgrade` step](production-installation-changes.md#apply-the-installation-change).
Skip the Installation Secret and checksum edits. Helm still runs the chart's
upgrade hooks.

After Helm succeeds, verify the live NetworkPolicies. Save the values you
applied as `<installationDirectory>/values.yaml`, owned by the upgrade
operator with mode `0600`. Resolve a relative `installationDirectory` from
the upgrade profile's directory. Use that file when you
[record the matching baseline](upgrade-baseline.md#record-the-release-and-its-configuration)
before the next [image upgrade](production-upgrade-command.md). Live preflight
rejects a baseline that differs from the release, and `--candidate-values`
cannot change `cluster.cidrs`.

Before reusing a [quickstart session](quickstart-session.md), update
`cluster.cidrs` in its JSON `VALUES_FILE` too. Preserve pending edits.

### Authenticate the image builder to ECR

For private ECR, create `openclaw-enterprise/controller` and `openclaw-enterprise/runtime` repositories, then authenticate the builder with [ECR’s authorization flow](https://docs.aws.amazon.com/AmazonECR/latest/userguide/registry_auth.html):

```bash
export OCC_IMAGE_REGISTRY="<aws-account-id>.dkr.ecr.$AWS_REGION.amazonaws.com"
export OCC_IMAGE_REPOSITORY="$OCC_IMAGE_REGISTRY/openclaw-enterprise"
export OCC_IMAGE_PLATFORM=linux/amd64
aws ecr get-login-password --region "$AWS_REGION" | \
  docker login --username AWS --password-stdin "$OCC_IMAGE_REGISTRY"
```

Retain these values for image publication. Builder login does not authorize node pulls.

[Build the controller and runtime](production-installation.md#build-and-publish-production-images) from one release or [copy verified images](private-registry-images.md) into a registry the nodes can pull from. Set `CONTROLLER_IMAGE` and `RUNTIME_IMAGE` to the resulting immutable references. The templates target AMD64 nodes, OpenShell 0.1.11 and Codex 0.164.0. Mirror the stock Gateway, supervisor and Sandbox runtime AMD64 manifests into the repository selected below, retaining their digests. Set `OPENSHELL_CHART` and `OCE_CHART` to the matching absolute chart archives or directories, `ENVOY_IMAGE` to the qualified proxy image, and `SANDBOX_REGISTRY`/`SANDBOX_REPOSITORY` to the stock-image mirror. Set `ADMIN_EMAIL`, `DATABASE_CIDRS` and `API_CIDRS` from the owner and network inventory. Create the system namespace before its policies and chart jobs. Use the source commit and image digests in the publication receipt.

<a id="openshell-gateway-upgrade-recovery"></a>

**Before upgrading an OpenShell Gateway from 0.1.8 to 0.1.9, stop Gateway writes and back up its database.** For the default encrypted database credential store, also secure a backup of its key-encryption key. [Credential storage](https://github.com/NVIDIA/OpenShell/blob/v0.1.8/deploy/helm/openshell/README.md#credential-storage)

Version 0.1.9 applies migration 10. The 0.1.8 Gateway refuses to open the migrated database. To return to 0.1.8, stop the 0.1.9 Gateway, restore the pre-upgrade database and its matching key if used, then start 0.1.8. Restoration discards Gateway database writes made after the backup. For a SQLite database, include its `-wal` and `-shm` files in the backup and the restore. After the restore, redeploy every running Agent. A Sandbox whose supervisor renewed its session after the backup can no longer authenticate, and its Agent fails every request while it still shows as active. [SQLite migration](https://github.com/NVIDIA/OpenShell/blob/v0.1.9/crates/openshell-server/migrations/sqlite/010_add_mutation_admission_expiry_index.sql) · [PostgreSQL migration](https://github.com/NVIDIA/OpenShell/blob/v0.1.9/crates/openshell-server/migrations/postgres/010_add_mutation_admission_expiry_index.sql)

Before upgrading to 0.1.11, render the Gateway chart with your existing values and compare `resources.requests` with `resources.limits`. The chart now defaults to limits of 2 CPUs and `2Gi` of memory. Kubernetes rejects a request above its limit. For example, if you request `4Gi`, set `resources.limits.memory` to at least `4Gi`. If your cluster policy permits running without limits, set `resources.limits` to `null` to keep only the requests.

Keep `enable_gateway_service_routing` set to `true` under `gatewayConfig."openshell.gateway"`, as in the installation template. OCC and the Agent Gateway connect to Harness HTTP and WebSocket services through the Gateway listener. The stock 0.1.11 chart disables this route by default.

<a id="openshell-gateway-admission-limit"></a>

The OpenShell values that the installation renders set `mutation_admission_limit_per_caller` to 5000 under `gatewayConfig."openshell.gateway"`. OpenShell 0.1.11 sets 1000 by default. This setting is the number of durable request admissions that one caller can hold. The OCC controller is one caller for every Namespace, an Agent redeploy uses about three admissions, and the Gateway keeps completed admissions for `mutation_replay_window_seconds` (default 24 hours). If deployments report [`SANDBOX_ADMISSION_LIMIT_REACHED`](../../reference/drivers/openshell-sandbox.md#troubleshooting) at your deploy rate, increase the value in the OpenShell Helm values and upgrade the release.

Register the GatewayClass before installing OCC. Installing the Envoy Gateway controller does not create a class named `eg`. On a fresh cluster, create the class only when absent. Stop if an existing class belongs to another controller.

```bash
class_json=$(kubectl --context "$CONTEXT" get gatewayclass eg --ignore-not-found -o json)
if [[ -z $class_json ]]; then
  kubectl --context "$CONTEXT" create -f - <<'YAML'
apiVersion: gateway.networking.k8s.io/v1
kind: GatewayClass
metadata:
  name: eg
spec:
  controllerName: gateway.envoyproxy.io/gatewayclass-controller
YAML
fi
kubectl --context "$CONTEXT" get gatewayclass eg -o json |
  jq -e '.spec.controllerName=="gateway.envoyproxy.io/gatewayclass-controller"'
kubectl --context "$CONTEXT" wait gatewayclass/eg --for=condition=Accepted --timeout=3m
```

### Check the prepared resources

Run [prerequisite diagnosis](prerequisite-diagnosis.md) after preparing the target
namespace and controllers. Save its plan as `$RUN_DIR/prerequisites.json`, using
`$KUBECONFIG`, `$CONTEXT`, `$PLATFORM_NS`, the installed controller names, and the
reviewed API/webhook CIDRs above. Set `peakAdditional` from the candidate chart
and put the intended cluster ARN in `eks.clusterArn`.

Use the same approved policy as for address collection.

```bash
KUBERC="$POLICY_FILE" TMPDIR="$RUN_DIR" \
  node scripts/diagnose-kubernetes-prerequisites.ts --require-kuberc \
  --config "$RUN_DIR/prerequisites.json"
```

If the command is killed, follow the [temporary credential cleanup instructions](prerequisite-diagnosis.md#run-and-interpret-the-checks).

Resolve failed and unknown checks before installing. Matching address inventory
does not prove that deployed NetworkPolicies or admission webhooks work; retain
the network and certificate checks above.

<a id="configure-the-protected-copies-and-install"></a>

[Configure protected database inputs](eks-openshell-installation.md#configure-the-protected-copies-and-install) in the installation guide.

<a id="2.-install-openshell-and-bootstrap-occ"></a>
<a id="2-install-openshell-and-bootstrap-occ"></a>

[Install OpenShell and bootstrap OCC](eks-openshell-installation.md#2-install-openshell-and-bootstrap-occ) in the installation guide.

<a id="set-the-production-browser-origins-before-installing-occ"></a>

[Set browser origins before installing OCC](eks-openshell-installation.md#set-the-production-browser-origins-before-installing-occ) in the installation guide.

<a id="configure-browser-access"></a>

[Configure browser access](eks-openshell-installation.md#configure-browser-access) in the installation guide.

<a id="read-the-protected-initial-owner-files"></a>

[Read the protected initial owner files](eks-openshell-installation.md#read-the-protected-initial-owner-files) in the installation guide.

<a id="install-the-loopback-tls-listener"></a>

[Install the loopback TLS listener](eks-openshell-installation.md#install-the-loopback-tls-listener) in the installation guide.

<a id="3.-authenticate-and-prepare-the-namespace"></a>
<a id="3-authenticate-and-prepare-the-namespace"></a>

[Authenticate and prepare the Namespace](eks-openshell-installation.md#3-authenticate-and-prepare-the-namespace) in the installation guide.

<a id="4-enroll-linear-and-protected-git"></a>
<a id="5-deploy-and-open-the-owners-agent"></a>
<a id="4.-prepare-the-operator-session"></a>
<a id="4-prepare-the-operator-session"></a>

[Prepare the operator session](eks-openshell-installation.md#4-prepare-the-operator-session) in the installation guide.

<a id="verify-workspace-routing"></a>

[Verify workspace routing](eks-openshell-installation.md#verify-workspace-routing) in the installation guide.
