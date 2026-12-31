# Deploy OpenClaw Enterprise on Amazon EKS

Choose how people will access OpenClaw Enterprise (OCE) on Amazon Elastic
Kubernetes Service (EKS) before you provision the cluster.

- [Evaluate OpenShell from one laptop](#evaluate-openshell-from-one-laptop).
  The OpenShell Gateway has
  [cluster-wide permissions](../../reference/drivers/openshell-sandbox.md#gateway-kubernetes-authority).
  This quickstart supports development and evaluation.
  [OpenShell production qualification](../../reference/drivers/openshell-sandbox.md#remaining-qualification-work)
  is incomplete.
- [Give a team shared HTTPS access](#give-a-team-shared-https-access).
  Use the custom Helm procedure and your own ingress for the control plane.
  The `openclaw` and `codex` profiles do not install OpenShell. Their Agent
  tools can read model keys. Use only test credentials and
  [development mode](../../reference/agents/deployment.md#development-mode)
  for those examples. Production Agents need a Sandbox and isolated credentials.
- For [stock Strands Box](#if-you-need-strands-box), check the separate
  cluster, node and admission requirements before provisioning.

On a private EKS cluster built with CloudFormation, we verified OCE startup
and authenticated OpenShell Gateway access. We have not verified this
Terraform walkthrough from a new AWS account through the first model reply.

## Prepare the cluster

Dedicate one Kubernetes cluster to each OCE Installation. Review the
[EKS infrastructure requirements](eks-openshell-setup.md#prepare-aws-infrastructure)
and [network policy limits](eks-openshell-installation.md#check-network-policy-coverage).
Arrange an approved connection to the private EKS API. Each installation
path below explains which kubeconfig and context to use.

Use the OCE checkout, CLI, chart and images for the same release. If you read
this on GitHub, start the [local docs preview](../../local-preview.md#start-the-preview)
from that checkout in a separate shell to see the embedded commands.

Keep the install receipt. If installation stops or its result is uncertain,
[reconcile the original attempt](production-handoff.md#resume-an-installation-in-progress)
before making another change.

### Check the operator host

Before provisioning, check that the operator host supports the
[credential owner's policy](prerequisite-diagnosis.md#keep-the-credential-plugin-policy-in-force).
The OCE inventory command requires one of the listed stock Linux amd64
kubectl builds. If you cannot use the approved policy, obtain the inventory
from the infrastructure owner. Use the Terraform helper only if the owner
permits its credential settings.

Before inspecting the cluster, set `POLICY_FILE` to the absolute path
of the approved policy. Run the following in your protected operator shell.
Repeat after the Terraform foundation check and in any new shell, which
can inherit `KUBECTL_KUBERC=false` or `KUBERC=off`.

```bash
unset KUBECTL_KUBERC
export KUBERC="${POLICY_FILE:?Set the approved policy path}"
```

Use `--require-kuberc` for OCE address collection and prerequisite diagnosis.

### Prepare infrastructure

For an existing cluster, keep its infrastructure workflow. Do not apply the
Terraform example to an existing EKS cluster or CloudFormation stack.
For a new cluster, follow the
[EKS Terraform guide](https://github.com/freeqaz-openai/oce-terraform/tree/main/targets/aws-eks)
through the foundation check. You need provisioning permissions and an IAM
role for Kubernetes administration. Check capacity in two Availability Zones,
NAT quotas and costs before applying the plan.

- For default EKS DNS, derive the cluster DNS address from the Service address
  range. Check it against the `kube-dns` Service in `kube-system` before
  configuring custom workers. Verify that Pods on each pool resolve Service names.
- Prepare policies for [DNS and storage](https://github.com/freeqaz-openai/oce-terraform/blob/main/targets/aws-eks/docs/system-network-policies.md)
  and [controllers and webhooks](eks-openshell-setup.md#enable-console-workspace-files)
  before enabling strict network policy. After both node groups join, refresh
  API and webhook addresses in the operator shell for your installation path.
  Verify allowed and denied traffic.
- Install the routing and certificate controllers on the control pool.
  For EKS 1.36, we checked the release manifests for
  [cert-manager 1.21.3](https://github.com/cert-manager/cert-manager/releases/tag/v1.21.3)
  and [Envoy Gateway 1.10.0](https://github.com/envoyproxy/gateway/releases/tag/v1.10.0)
  (includes Gateway API). For OpenShell, also install
  [Agent Sandbox 0.5.2](https://github.com/kubernetes-sigs/agent-sandbox/releases/tag/v0.5.2).
  We have not run this combination on EKS. Allow any Helm Jobs such as
  cert-manager's `startupapicheck` in the relevant policies.
- Verify certificate issuance, encrypted volume mounts and image pulls.
  Check TLS against the private PostgreSQL server's CA as both the application
  and migration users. For Codex, install and verify the configured
  [seccomp profile](../../reference/drivers/kubernetes-compute.md#requirements)
  on each eligible Agent node, including replacements.

## Evaluate OpenShell from one laptop

First [prepare the cluster](#prepare-the-cluster). That section links to the
release preview and the recovery procedure for an interrupted installation.

If you use Terraform, stop after the foundation check and skip profile generation.
Read the cluster name, ARN and Region with `terraform output -json oce_cluster`
in the target directory.

1. Open a new Bash session in the OCE checkout. Restore the
   [approved policy](#check-the-operator-host) before inspecting the cluster.
2. Follow [EKS setup](eks-openshell-setup.md) to select the cluster, connect
   to the private API and refresh addresses. Keep the resulting `RUN_DIR`.
   On a fresh cluster, create `oce-system` before you
   [check the prepared resources](eks-openshell-setup.md#check-the-prepared-resources).
   Resolve failed and unknown checks.
3. [Install OpenShell and OCE](eks-openshell-installation.md) in the same
   session. Keep the quickstart's `.oce.localhost` names and port 18443.
   The browser uses a laptop port forward. Let the installer create the
   bootstrap Secret. Save `$RUN_DIR/install-receipt`, sign in and verify
   the default Namespace is ready.
4. [Deploy a Codex Agent](deploy-first-agent.md) with your model credential.
   Send `Reply with OCE_READY.` in **Open Agent UI**. Check the reply and
   reopen the same conversation.

After the trial, follow [EKS cleanup](eks-cleanup.md). Check for retained
volumes, backups and ongoing charges.

## Give a team shared HTTPS access

First [prepare the cluster](#prepare-the-cluster). Use the release preview
for embedded commands and keep the receipt for recovery.

Follow the [custom Helm installation](production-installation.md) in one
protected Bash session. Use your approved private API connection. Skip the
OpenShell quickstart's cluster selection, tunnel setup and installer.

If you used Terraform, keep the shell and the
[checked handoff](production-installation-preparation.md#use-a-terraform-managed-eks-cluster)
values for `KUBECONFIG_FILE`, `CONTEXT`, `OCC_INPUT_DIRECTORY` and `TF_TARGET_DIR`.
For an existing cluster, select its approved kubeconfig, context, cluster ARN
and protected input directory. Use the shared Namespace (default `openclaw-system`).

The production procedure reads `$OCC_INPUT_DIRECTORY/kubeconfig` and uses
it to create the Namespace. Check that file **before collecting addresses**.

- Preserve the checked Terraform file. If the required file is absent, stage
  the approved kubeconfig there with mode `0600`. Keep referenced files and
  credential programs available.
- Verify mode `0600` and check the selected API server and certificate authority
  against the intended EKS cluster. Two clusters can share a context name.
  Stop on a mismatch. Do not overwrite an existing file.
- Use this verified file for both `KUBECONFIG_FILE` and `KUBECONFIG` with the
  same checked `CONTEXT` through installation. Keep these values when adapting
  examples. Recheck the target before the first write.

Before you [refresh API and webhook addresses](eks-openshell-setup.md#refresh-api-network-policies-after-the-node-groups-join),
set `EKS_CLUSTER_ARN` for your cluster, `RUN_DIR` to an existing private
temporary directory and `POLICY_FILE` to the approved absolute path.
Restore the [operator policy](#check-the-operator-host). Use the refreshed
API CIDRs and actual node placement in the shared profile.

1. Review the [browser trust requirements](native-admin.md#production-requirements).
   Use a fresh Agent domain. In shared-cookie mode, reserve the common DNS
   suffix for trusted OCE ingress hosts. Plan DNS, TLS and proxy settings for
   the Console and wildcard Agent hosts. Route both to the OpenClaw Control
   Plane API Service. Keep Envoy private. The chart does not create this ingress.
2. Before rendering the [profile](installation-profiles.md#prepare-inputs),
   choose sign-in and set the shared browser addresses. For example, use
   `https://console.oce.example.com` for `controlPlane.authBaseUrl` and
   `agents.oce.example.com` for `controlPlane.agentNativeAdminDomain`.
   Put the wildcard in DNS and the certificate. Plan any OpenID Connect (OIDC)
   settings now. Install with password sign-in first.
3. [Prepare workspace access](production-installation.md#prepare-workspace-access)
   and complete the prerequisite checks. Apply [namespaced ingress resources](native-admin.md#install-on-an-existing-cluster)
   only after the target Namespace exists.
4. [Prepare the private Secret Namespace](production-secret-namespace.md) when
   it appears in the reviewed render. Then [provision the system Secrets and install](production-installation.md#provision-system-secrets-and-install),
   then authenticate to the API. The installer generates bootstrap credentials
   unless you select existing-Secret mode. For OIDC, verify the recovery
   administrator before [activating external sign-in](production-installation.md#enable-external-browser-sign-in).
5. Verify Console sign-in with a team member's own account. Before deploying
   an Agent, [check runtime isolation](production-agents.md#configure-the-agent-runtime).
   Stop before production deployment if the Agent or its tools can read the
   model key. For a model Source, the deployer and Agent each need
   [`operate` on that Source](production-agents.md#grant-the-agent-access-to-its-model-source).
   Check a model reply and [browser access](native-admin.md#configure-each-agent).
   Browser sign-in does not grant repository access. Record the [operations handoff](production-handoff.md).

Before later Helm configuration changes, [check the deployed revision, live images
and candidate render](production-installation-changes.md#check-the-live-release).
Stop on drift or missing evidence before patching Secrets or submitting Helm.
Guarded Box releases use their separate recovery procedure linked there.

## If you need Strands Box

The [stock launcher preview](../../reference/drivers/strands-box.md#stock-launcher-preview)
needs a separate installation. Verify Pod user namespaces, the
[AppArmor and seccomp profiles](../../../deploy/runtime/strands-box/profiles/README.md)
and the [Box companion image](../integrations/build-strands-box-companion.md).
We tested a dedicated Ubuntu `amd64` worker with AppArmor. The Amazon Linux
2023 kernel we checked lacked AppArmor. Verify profile enforcement on each
worker image before scheduling Box there.

Managed EKS does not expose the RuntimeClass exemption used by the Restricted
setup. On Kubernetes 1.36, follow the [guarded tenant procedure](../../reference/drivers/kubernetes-compute/configuration.md#guarded-stock-box-tenant).
Bind one empty OCE-managed Namespace by its generated name and live UID.
The binding rejects adopted Namespaces. Select managed model delivery through
the [stock Box installation profile](strands-box-installation.md#2-bootstrap-with-pod-security-restricted).
Keep its Source grants, recipient restrictions and credential isolation checks.

Leave the exemption off. Stop workload writers before changing labels.
Keep enforcement Restricted until an independent administrator protects the
admission guard and you verify it on every serving API server. Change only
enforcement to Baseline for that tenant. Keep audit and warn Restricted.
Verify both allowed and denied admission before starting writers. If checks
fail, keep writers stopped and restore Restricted.

The binding does not install the guard. For a fresh installation, follow
[Install OCE with Strands Box on EKS](strands-box-installation.md).
Keep enrollment closed until the admission, workload and recovery checks
pass. The guide covers staged upgrades and isolated synthetic managed model
verification. Real provider credentials, two-Agent delivery, Git and production
use need separate acceptance. These checks do not qualify arbitrary existing
installations for upgrade.
