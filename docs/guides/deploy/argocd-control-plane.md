# Manage the OCE chart directly with Argo CD

On a prepared cluster, point one [Application](../../../deploy/examples/argocd/occ/application.yaml) at `deploy/helm/openclaw-enterprise`. Keep site settings in one private values file. Argo CD owns the OpenClaw Control Plane (OCC) resources.

**Use a fresh evaluation installation.** Keep the chart and images fixed. This example supports configuration changes at the same release. Pending migrations block rollout. For coordinated upgrades, writer shutdown and Helm recovery, choose the [CLI-managed release](argocd.md#install-occ-once) from the start.

Keep optional channel egress disabled. The example project excludes the extra routes and worker-populated Secrets used by that fleet. Skip the optional channel setup in the shared guides.

Use manual full syncs. Do not run `occ installation install`, Helm upgrades or Helm rollback against this Application. Argo CD renders the chart without creating Helm release history.

1. **Bootstrap once.** Start with zero workers. A retained Job requires empty migration history, runs migrations and registers the first administrator.
2. **Bind the Installation.** Record its authenticated ID in the Application and switch the site to verification. A separate Job checks startup settings, current migrations and the administrator before each subsequent rollout.
3. **Change settings.** [Update the private values file](argocd-sync.md#change-settings-at-the-same-release) and sync the same chart. On failure, [inspect the original operation](argocd-sync.md#recover-or-stop) before another write.

## Prepare the cluster and Secrets

Start at the root of the OCE checkout you plan to deploy. Check that `deploy/helm/openclaw-enterprise/templates/_helpers.tpl` handles `installation.argoCD`. Keep one protected Bash session throughout. Check the [routing requirements](workspace-routing.md#requirements) before installing or reusing Envoy Gateway.

On GitHub, open the [cluster installation commands](https://github.com/openclaw/openclaw-enterprise/blob/c3a1089138e4d28c420b4e4839fd03b4bfdec276/docs/snippets/openshell-quickstart/cluster-installation.md) and [browser access commands](https://github.com/openclaw/openclaw-enterprise/blob/c3a1089138e4d28c420b4e4839fd03b4bfdec276/docs/snippets/openshell-quickstart/cluster-browser-access.md) alongside this guide. These files contain the commands behind the `<Snippet>` tags in the setup guides. Follow the stopping points below. You can follow the same files under `docs/snippets/openshell-quickstart/` in your release checkout. The [local preview](../../local-preview.md#start-the-preview) shows the commands inline and is optional.

1. On Amazon EKS, [select the cluster and prepare the images](eks-openshell-setup.md#1-prepare-the-cluster-and-images) even if the infrastructure already exists. Skip manual Agent Sandbox and OpenShell installs. Stop after GatewayClass `eg` is accepted. Keep `RUN_DIR`, the private kubeconfig and the image digests. For another cluster, use [Kubernetes setup](kubernetes-setup.md) through the same check.
2. Follow [Argo CD preparation](argocd.md#prepare-the-cluster) through **Sync OpenShell**. Skip any setup you already completed. Check the Sandbox webhook, Gateway, storage and client certificates even when another team owns these dependencies. Skip **Install OCC once**.
3. On EKS, [check the prepared resources](eks-openshell-setup.md#check-the-prepared-resources), then [check network policy coverage and prepare database access](eks-openshell-installation.md#check-network-policy-coverage).
4. In step 2 of [EKS installation](eks-openshell-installation.md#2-install-openshell-and-bootstrap-occ) or [Kubernetes setup](kubernetes-setup.md#2-install-openshell-and-bootstrap-occ), run the `CLUSTER_DOMAIN` assignment and confirm the result is `cluster.local`. Skip the OpenShell Helm commands. Run **Prepare OCC after OpenShell is ready** through creation of `occ-installation-startup`. Return here before the CLI install.

## Supply bootstrap credentials

Prepare [both bootstrap files](production-installation-preparation.md#optional-supply-bootstrap-credentials) once. Replace `/secure/occ` in the generation example with your private `OCC_SECRET_DIR`. Create the Secret here only. Both database URLs must reach the same fresh database with their separate roles. Protect the Secrets against replacement throughout each rollout.

```bash
set -euo pipefail
set +x
umask 077
k=(kubectl --kubeconfig "${KUBECONFIG:?}" --context "${CONTEXT:?}")
"${k[@]}" -n oce-system create secret generic occ-bootstrap-credentials \
  --from-file="admin-password=${OCC_SECRET_DIR:?}/admin-password" \
  --from-file="admin-service-key=$OCC_SECRET_DIR/admin-service-key"
export OCC_SERVICE_KEY_FILE="$RUN_DIR/owner.json"
jq -n --rawfile key "$OCC_SECRET_DIR/admin-service-key" \
  '{data:{key:$key}}' > "$OCC_SERVICE_KEY_FILE"
test -s "$OCC_SERVICE_KEY_FILE"
"${k[@]}" -n oce-system get secret occ-bootstrap-credentials -o name
```

## Bootstrap once

Set `SITE` to the root of a private Git checkout for site values. Copy the [project](../../../deploy/examples/argocd/occ/project.yaml) and [Application](../../../deploy/examples/argocd/occ/application.yaml) into a separate protected directory. Set `APPS` to that directory. Use absolute paths. Keep `RUN_DIR` and credentials outside Git.

```bash
mkdir -p "${SITE:?}/oce"
jq --arg envoy "${ENVOY_IMAGE:?}" '
  del(.images.controller) |
  .installation.argoCD.phase = "bootstrap" |
  .gatewayRouting.envoyImage = $envoy |
  .worker.replicaCount = 0
' "$RUN_DIR/values.json" | yq -P > "$SITE/oce/values.yaml"
```

Review and publish only the site settings and Secret references. Replace the example repository URL in both manifests. Give Argo separate read access to the private repository. Set the two `targetRevision` fields to the exact chart and values commits. Use a chart revision that implements this mode.

In the Application's `helm.valuesObject`, pin `images.controller` to `CONTROLLER_IMAGE` and leave `installation.argoCD.installationId` empty for this first sync. Argo gives these settings precedence over the site file. Protect the Application separately. Keep the approved chart, controller, runtime and Envoy pins with your private records.

Check existing owners, including Helm releases, Jobs and cluster RBAC. Start with unused names. Create the project once or have its owner check the permissions. Record the new Application identity.

```bash
"${k[@]}" create -f "${APPS:?}/project.yaml"
"${k[@]}" create -f "$APPS/application.yaml" -o json > "$RUN_DIR/accepted-app.json"
```

Follow [the full sync checks](argocd-sync.md#run-a-full-sync). Expect `oce-bootstrap` with `--expect-empty` and `--require-fresh`. Save its UID, Pod outcomes and the operation record. On first success run `cp "$run/bootstrap-uid" "$RUN_DIR/first-job-uid"` once. Require a ready API and a programmed Gateway. In step 2, skip the live Envoy patch because the chart sets the image. Run the checks from `kubectl ... wait gateway/oce-agent-gateways` through the private Service check.

## Bind the Installation and start the worker

Resume at **Configure browser access** in [EKS installation](eks-openshell-installation.md#configure-browser-access) or [Kubernetes setup](kubernetes-setup.md#2-install-openshell-and-bootstrap-occ). Keep `OCC_SERVICE_KEY_FILE` set to your own file. In step 3 run the first block through `save_session`. It records the actual trusted Envoy addresses and stages the worker settings. Skip `upgrade_installation`, which needs Helm history.

Check the current API's Secret binding and compare the staged Installation, including both runtime image references, with the approved inputs. Use a new immutable Secret so the running API keeps the previous file until rollout.

```bash
id=$(request GET /installation | jq -er '.data.id')
printf '%s\n' "$id" > "$RUN_DIR/installation-id"
next=occ-installation-r2
kube -n "$PLATFORM_NS" create secret generic "$next" \
  --from-file="installation.yaml=$INSTALLATION_FILE" --dry-run=client -o json |
  jq --arg id "$id" '.immutable=true | .metadata.annotations["openclaw.dev/installation-id"]=$id' |
  kube -n "$PLATFORM_NS" create -f -
checksum=$(sha256sum "$INSTALLATION_FILE" | cut -d ' ' -f 1)
yq -o=json "$SITE/oce/values.yaml" |
  jq --arg next "$next" --arg checksum "$checksum" '
    .installation.argoCD.phase = "verify" |
    .installation.secretName = $next |
    .controlPlane.installationChecksum = $checksum |
    .worker.replicaCount = 1
  ' | yq -P > "$RUN_DIR/next-values.yaml"
cp "$RUN_DIR/next-values.yaml" "$SITE/oce/values.yaml"
```

Read the staged Secret back privately before publishing. If a secret controller manages the file, wait for the new version first. A checksum change can trigger rollout before the intended bytes arrive.

```bash
kube -n "$PLATFORM_NS" get secret "$next" -o json |
  jq -er --arg id "$id" '
    select(.immutable and .metadata.annotations["openclaw.dev/installation-id"] == $id) |
    .data["installation.yaml"] | strings' |
  base64 -d | cmp - "$INSTALLATION_FILE"
```

Publish the reviewed site file. In the **same Application change**, advance the values commit and set `helm.valuesObject.installation.argoCD.installationId` to the recorded ID. Keep that ID for the life of the installation. Protect the deployment repository against reverting this transition.

[Update the Application and verify the sync](argocd-sync.md#update-the-application). Both database connections must identify the recorded Installation. Check that the original bootstrap Job remains and both Deployments are ready. Authenticate with the original account. Preserve its recovery files. Retire the bootstrap Secret with its owner once no active consumer needs it. Keep its name reserved in the Application. Repeat a full sync to confirm that verification works without the Secret.

Resume step 3 at **Apply tenant bindings**. Wait for the default Namespace to report `ready` before you [deploy an Agent](deploy-first-agent.md). Skip optional procedures that call Helm. For the next configuration change, [update the site values](argocd-sync.md#change-settings-at-the-same-release).
