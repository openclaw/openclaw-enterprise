# Deploy OpenClaw Enterprise on Amazon EKS

Install OpenClaw Enterprise (OCE) with OpenShell, send a prompt to a Codex
Agent and reopen the conversation. Use a dedicated cluster because the
OpenShell Gateway has [cluster-wide permissions](../../reference/drivers/openshell-sandbox.md#gateway-kubernetes-authority).
If you need [Strands Box](#if-you-need-strands-box), check its requirements
before choosing your nodes.

On a private EKS cluster provisioned with CloudFormation, we verified OCE
startup and authenticated access to the OpenShell Gateway. We have not yet
run this Terraform walkthrough from a new AWS account through the first model
reply. [Production qualification](../../reference/drivers/openshell-sandbox.md#remaining-qualification-work)
is in progress.

## 1. Create the cluster

You need AWS provisioning permissions, an existing IAM role for Kubernetes
administration, a way to [reach the private EKS API](eks-private-access.md)
and a model credential for the first Agent. Check the
[credential policy requirements](prerequisite-diagnosis.md#keep-the-credential-plugin-policy-in-force)
for your operator host, including which `kubectl` builds can collect the EKS inventory.

```bash
aws sts get-caller-identity
git clone https://github.com/freeqaz-openai/oce-terraform.git
git clone https://github.com/openclaw/openclaw-enterprise.git
export OCE_CHECKOUT="$PWD/openclaw-enterprise"
cd oce-terraform/targets/aws-eks
export TF_TARGET_DIR="$PWD"
```

Follow the [EKS Terraform guide](https://github.com/freeqaz-openai/oce-terraform/tree/main/targets/aws-eks)
through the foundation check. Skip the custom Helm profile. If you already
manage the cluster, use its existing infrastructure workflow.

- Choose two Availability Zones with capacity. Check NAT quotas and review
  the plan and costs before applying it.
- Before enabling strict network policy, prepare policies for
  [DNS and storage](https://github.com/freeqaz-openai/oce-terraform/blob/main/targets/aws-eks/docs/system-network-policies.md)
  and the [controllers and webhooks](eks-openshell-setup.md#enable-console-workspace-files).
  Refresh the API and webhook addresses after both node groups join.
  EKS can change these addresses during setup.
- Install cert-manager, Gateway API, Envoy Gateway and Agent Sandbox on the
  control pool. For EKS 1.36, we checked the release manifests for
  [cert-manager 1.21.3](https://github.com/cert-manager/cert-manager/releases/tag/v1.21.3),
  [Agent Sandbox 0.5.2](https://github.com/kubernetes-sigs/agent-sandbox/releases/tag/v0.5.2)
  and [Envoy Gateway 1.10.0](https://github.com/envoyproxy/gateway/releases/tag/v1.10.0)
  (includes Gateway API). We haven't run that combination on EKS.
  If you use Helm, account for extra Jobs such as cert-manager's
  `startupapicheck` in your network policies.
- Verify allowed and denied traffic, certificate issuance and an encrypted
  volume mount.

Keep the cluster name, ARN and Region for the next step. If you used the
Terraform example, read them from its outputs.

```bash
terraform -chdir="$TF_TARGET_DIR" output -json oce_cluster
```

## 2. Prepare OCE

Open a new terminal with your approved credential policy. In Bash, go to
the `openclaw-enterprise` checkout and follow
[EKS setup](eks-openshell-setup.md) for your selected release. Use the
matching CLI, chart and images. OCE’s
`--require-kuberc` check rejects `KUBECTL_KUBERC=false` from the Terraform
check. Keep the OCE shell open through your first Agent.

- Verify access to the cluster from this shell. Check for Ready nodes in
  both the `control` and `agents` pools.
- Provide private PostgreSQL and verify TLS with the database CA as both
  the application user and the migration user.
- Verify image pulls and the [Agent node seccomp profile](../../reference/drivers/kubernetes-compute.md#requirements).
- Create `oce-system` on a fresh cluster, then run
  [prerequisite diagnosis](prerequisite-diagnosis.md). Resolve failed or
  unknown checks.

## 3. Install and sign in

The quickstart serves HTTPS on your laptop. For team access, plan
[shared ingress](native-admin.md#install-on-an-existing-cluster) before
installing. Route the Console and wildcard Agent hosts to the OCE API,
keep Envoy private and choose password sign-in or [OIDC](oidc-sign-in.md).

[Install OpenShell and OCE](eks-openshell-installation.md) in the same shell.
The guide installs the OpenShell Gateway with Helm, then runs
`occ installation install`. Let the installer create the bootstrap Secret.
Save `$RUN_DIR/install-receipt`. Sign in and verify the default Namespace is ready.

Reading on GitHub? Open the [installation commands](https://github.com/openclaw/openclaw-enterprise/blob/e7b837c15f3a67ee7d0763b0266f70b1768895bf/docs/snippets/openshell-quickstart/cluster-installation.md)
and [browser setup](https://github.com/openclaw/openclaw-enterprise/blob/e7b837c15f3a67ee7d0763b0266f70b1768895bf/docs/snippets/openshell-quickstart/cluster-browser-access.md)
or start the [docs preview](../../local-preview.md#start-the-preview) in a
second shell to see the embedded steps for your release.

## 4. Verify your first Agent

[Deploy a Codex Agent](deploy-first-agent.md) with your model credential.
When its revision is active, select **Open Agent UI** and send
`Reply with OCE_READY.` Check the reply, close the tab and reopen the same
conversation. For a shared installation, verify access as a team member too.

Keep the [operations handoff](production-handoff.md). For a trial, follow
[EKS cleanup](eks-cleanup.md) and check for retained volumes, backups and
ongoing charges.

## If you need Strands Box

The [stock Box launcher](../../reference/drivers/strands-box.md#stock-launcher-preview)
needs a RuntimeClass exemption in Pod Security Admission. Managed EKS does
not expose that setting. Keep Restricted enforcement on EKS. The
[alternative for managed EKS](https://github.com/openclaw/openclaw-enterprise/pull/8106)
is still under review.

For the Box preview, use a separate cluster where you control admission.
Verify user namespaces, AppArmor and seccomp on the worker. The Amazon
Linux 2023 kernel we checked lacked AppArmor. Build the
[Box companion](../integrations/build-strands-box-companion.md), install the
[admission policy and deny binding](../../flows/strands-box-companion.md#stock-launcher)
before granting the exemption, and follow the stock launcher setup in
place of the OpenShell Gateway steps.
