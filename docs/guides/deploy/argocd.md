# Deploy OCE with Argo CD

If your cluster already has Agent Sandbox, OpenShell and the routing controllers,
start with the [single OCE chart in Argo CD](argocd-control-plane.md). That
experiment supports a fresh installation and configuration changes at the same
release. For coordinated schema and image upgrades, keep the OpenClaw Control
Plane (OCC) CLI in charge of the Helm release.

On a fresh evaluation cluster, install in this order.

1. Sync [Agent Sandbox 0.5.2](../../../deploy/examples/argocd/agent-sandbox.yaml). Wait for its API and conversion webhook.
2. Sync [OpenShell 0.1.12](../../../deploy/examples/argocd/openshell-gateway.yaml). Check the Gateway, storage and client certificates.
3. Install the [OCE chart](../../../deploy/helm/openclaw-enterprise/Chart.yaml). Choose one owner, either Argo CD or `occ`.

**Why keep a Helm release?** [Argo CD renders Helm templates on every sync](https://argo-cd.readthedocs.io/en/stable/user-guide/helm/#helm-hooks). The default OCE chart renders a fresh database check and administrator bootstrap on install. Pointing Argo at that chart with the defaults can replace the original Job and repeat both checks. The OCC upgrade command needs Helm history to stop writers, check migrations and recover an interrupted release.

## Prepare the cluster

Before installing or reusing Envoy Gateway, check the [routing requirements](workspace-routing.md#requirements). Use a supported controller with the [privilege escalation fix](https://github.com/envoyproxy/gateway/security/advisories/GHSA-gmx8-fhfh-mgjx). Keep optional channel egress disabled in this example.

Follow [Amazon EKS](eks-openshell-setup.md) or [Kubernetes](kubernetes-setup.md) through the GatewayClass check in step 1. Return here before prerequisite diagnosis or step 2. Keep the protected Bash session, private kubeconfig and release checkout.

- Skip the manual installs of Agent Sandbox and OpenShell. If either already has an owner, keep that owner. Skip that Application and verify the existing service.
- For direct Argo ownership, supply the bootstrap Secret yourself. For CLI installation, leave `occ-bootstrap-credentials` absent for the CLI to create. If you run the CLI with [both bootstrap credentials](production-installation-preparation.md#optional-supply-bootstrap-credentials), pass `--bootstrap-credentials=existing` to `occ installation install` and use your matching owner files. After an interrupted attempt, [inspect the original receipt](production-handoff.md#resume-an-installation-in-progress) first.

Check these cluster requirements before syncing.

- Prepare PostgreSQL, storage and enforced network policy. Install [cert-manager, Gateway API, Envoy Gateway and their custom resource definitions (CRDs)](workspace-routing.md#requirements) once. Use `envoy-gateway-system` for Envoy Gateway and wait for it to accept GatewayClass `eg`. On EKS, check [service port and egress restrictions](eks-openshell-installation.md#check-network-policy-coverage). For k3d use a disposable cluster and test storage. Local success cannot establish EKS isolation.
- Use Argo CD on the target cluster. For a new instance, follow [Argo CD setup and CLI login](https://argo-cd.readthedocs.io/en/stable/getting_started/) with the [3.6.4 manifest](https://github.com/argoproj/argo-cd/blob/v3.6.4/manifests/install.yaml), namespace `argocd` and matching CLI. Allow the Argo CD repository server to read the chart repositories. Restrict changes and sync access to trusted platform operators. Both dependency charts grant cluster permissions.
- Use the example project or an equivalent policy. Review the cluster roles, bindings and CRDs. **If another team owns the Sandbox APIs or conversion webhook, skip the entire Agent Sandbox Application.** Its controller patches the conversion service and CA on all four webhook CRDs, even if you skip rendering CRDs. Leave extensions unused in this example.
- Prepare `agent-sandbox-system` and `oce-system` before syncing. For each missing namespace, run `kubectl --kubeconfig "${KUBECONFIG:?}" --context "${CONTEXT:?}" create namespace NAME` with its name. Both Applications leave namespace creation off. Keep the names and the `cluster.local` DNS domain. The webhook, Gateway callback and certificates depend on them.
- Allow DNS and Kubernetes API traffic for both controllers and the OpenShell certificate Job. In `oce-system`, select `app.kubernetes.io/instance=openshell-gateway` with `app.kubernetes.io/name=openshell` for the Gateway or `openshell-certgen` for the Job. Permit both sides of OCC API and worker traffic to the Gateway on TCP 8080. Neither Application installs these policies.
- Allow API server access to the Sandbox webhook. On EKS, verify the Service port 443 to Pod port 9443 mapping with your policy engine. Check actual conversion and permitted and denied connectivity before relying on isolation.

Copy the [project](../../../deploy/examples/argocd/project.yaml) and the two Applications into your deployment repository. Review changes there. Keep the Application names equal to the chart release names so tracking labels match selectors. Apply each file from the reviewed commit when its prerequisites are ready. Both Applications use manual full syncs. Leave automatic pruning off.

### Adjust the values

Edit `spec.source.helm.valuesObject` in each file.

- **Placement.** Match `oce-role: control` to your nodes. The certificate Job schedules separately. Keep Agent workloads on their own pool.
- **Resources.** Set Gateway CPU and memory requests and limits in `resources`. The [OpenShell chart no longer supplies defaults](eks-openshell-setup.md#openshell-gateway-upgrade-recovery).
- **Storage.** Set OpenShell `server.dataStorageClass`, for example `encrypted-gp3` on EKS or `local-path` for disposable k3d storage.
- **Private registry.** Mirror the Sandbox controller with immutable tag `v0.5.2` and set `image.repository`. The chart also uses the tag as a label. Set the registry, repository and verified destination digest for each OpenShell image (`gateway`, `sandboxRuntime`, `supervisor`). Check [pull access](private-registry-images.md) on every eligible node.
- **OCE version.** Use [matching controller and runtime digests](published-images.md), chart and CLI from one release. Keep reviewed pins and nonsecret values in Git. Store credentials, receipts and private cluster files separately.

## Prepare the dependency syncs

Set `DEPS` to the directory with your reviewed files. Verify that the Argo CLI points at the instance on the same cluster as `CONTEXT`. Define `k` even if you reuse a dependency. Skip the project creation if your platform team manages it.

```bash
k=(kubectl --kubeconfig "${KUBECONFIG:?}" --context "${CONTEXT:?}")
"${k[@]}" create -f "${DEPS:?}/project.yaml"
```

Use one operator. Compare the live source and Helm values with the reviewed file before each sync. A failed sync can leave the previous workloads healthy. Tag each operation so you can tell which attempt succeeded. This helper uses jq and yq v4.

```bash
sync_dependency() {
  local app=$1 pin run
  pin=$(yq -er '.spec.source.targetRevision' "${DEPS:?}/$app.yaml") || return 1
  "${k[@]}" -n argocd get application "$app" -o json |
    jq -e --arg pin "$pin" '
      ($pin | test("^[0-9a-f]{40}$")) and .spec.source.targetRevision == $pin and
      .operation == null and .spec.syncPolicy.automated == null and
      .spec.syncPolicy.retry == null and
      all(.spec.syncPolicy.syncOptions[]?; . != "ApplyOutOfSyncOnly=true")' >/dev/null || return 1
  run=$(mktemp -d "${RUN_DIR:?}/$app.XXXXXXXX") || return 1
  printf 'Keep this sync directory %s\n' "$run"
  argocd app sync "$app" --strategy hook --retry-limit 0 --info "run=${run##*/}" --timeout 600 || return 1
  argocd app wait "$app" --operation --sync --health --timeout 600 || return 1
  "${k[@]}" -n argocd get application "$app" -o json > "$run/result.json" || return 1
  jq -e --arg run "${run##*/}" --arg pin "$pin" '
    .status.operationState as $op |
    any($op.operation.info[]?; .name == "run" and .value == $run) and
    ($op.operation.sync.resources | length) == 0 and
    .spec.source.targetRevision == $pin and .operation == null and
    $op.phase == "Succeeded" and $op.syncResult.revision == $pin and
    .status.sync.revision == $pin and .status.sync.status == "Synced" and
    .status.health.status == "Healthy"
  ' "$run/result.json"
}
```

Continue only when the function succeeds and prints `true`. After a timeout or disconnect, inspect the Application’s `status.operationState`. Match `operation.info` to the last part of the printed directory path. Resolve that attempt before starting another.

## Sync Agent Sandbox

Create the Application once. If you reuse an existing controller, skip creation and sync. Adapt the readiness checks to its names.

```bash
"${k[@]}" create -f "$DEPS/agent-sandbox.yaml"
sync_dependency agent-sandbox
"${k[@]}" wait --for=condition=Established crd/sandboxes.agents.x-k8s.io --timeout=2m
"${k[@]}" -n agent-sandbox-system rollout status deploy/agent-sandbox-controller --timeout=3m
"${k[@]}" get --raw /apis/agents.x-k8s.io/v1beta1 |
  jq -e 'any(.resources[]; .name == "sandboxes")'
"${k[@]}" get crd sandboxes.agents.x-k8s.io -o json |
  jq -e '(.spec.conversion.webhook.clientConfig.caBundle | length) > 0'
"${k[@]}" -n agent-sandbox-system get endpointslice \
  -l kubernetes.io/service-name=agent-sandbox-webhook-service -o json |
  jq -e 'any(.items[]?.endpoints[]?; .conditions.ready == true)'
```

The controller maintains the webhook CA. Preserve it across syncs. After an Agent creates a Sandbox, read the same object through both served API versions to exercise conversion. Resolve errors before relying on the webhook.

## Sync OpenShell

If you reuse an existing Gateway, keep its keys. Skip Secret creation, Application creation and sync. Check storage, rollout and credentials with its owner.

Provision a stable Secret named `openshell-kek` in `oce-system` through your secret manager. Its `key-encryption-key` field must contain the **single-line standard base64 text of 32 random bytes** after Kubernetes decodes the field. Back it up with the Gateway database. The stock chart can generate a different key on each offline render. The example references the external key through `server.credentialStorage.existingSecret`.

If the Secret manager supplies a protected file instead of creating the Kubernetes Secret, create it once. The file must hold that same base64 text without a trailing newline. Never replace an existing key during setup.

```bash
"${k[@]}" -n oce-system create secret generic openshell-kek \
  --from-file="key-encryption-key=${KEK_FILE:?}"
```

Check the reference and sync.

```bash
"${k[@]}" -n oce-system get secret openshell-kek -o json |
  jq -e '(.data["key-encryption-key"] // "") | @base64d |
    gsub("\\A\\s+|\\s+\\z"; "") |
    test("\\A[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=?\\z")' >/dev/null
"${k[@]}" create -f "$DEPS/openshell-gateway.yaml"
sync_dependency openshell-gateway
"${k[@]}" -n oce-system rollout status statefulset/openshell-gateway --timeout=5m
"${k[@]}" -n oce-system get pvc
"${k[@]}" -n oce-system get secret openshell-server-tls openshell-client-tls \
  openshell-jwt-signing-key -o name
```

Confirm a bound data claim. If rendering reports a missing Sandbox API, check discovery on the destination and hard-refresh the Application. Keep the chart preflight enabled. A sync wave inside a single render cannot make a missing API discoverable.

## Install OCC once

For [direct Argo CD ownership](argocd-control-plane.md), continue there and skip the remaining Helm steps.

Finish the cluster checks in your setup guide. You can omit `OPENSHELL_CHART`, `SANDBOX_REGISTRY` and `SANDBOX_REPOSITORY` when Argo CD manages OpenShell. On EKS, run [prerequisite diagnosis](eks-openshell-setup.md#check-the-prepared-resources) with the installed controller names. In step 2 of [EKS installation](eks-openshell-installation.md#2-install-openshell-and-bootstrap-occ) or [Kubernetes setup](kubernetes-setup.md#2-install-openshell-and-bootstrap-occ), set `CLUSTER_DOMAIN` and continue at **Prepare OCC after OpenShell is ready**. On GitHub, open `docs/snippets/openshell-quickstart/cluster-installation.md` in the same checkout.

The guide builds the Installation and Helm values from the live Gateway address and your network inventory. Review them before running `occ installation install`. Let the CLI create the bootstrap Secret once and preserve the owner files it writes. Supply database URLs, CA, authentication and routing keys outside Git. Leave the live Installation Secret under the release operator's control.

On GitHub, open `cluster-browser-access.md` in the same directory for browser access and the initial owner files. Finish the routing and Namespace steps before [deploying an Agent](deploy-first-agent.md). The worker starts at zero until the operator records the actual trusted proxy addresses.

## Repeat, upgrade or recover

- **Repeat a sync.** After worker activation, record both Application revisions, the Helm revision, Installation ID, current initialization Job UID and an Agent workspace marker. If you resumed a saved session, [restore `DEPS`, `k` and the function](#prepare-the-dependency-syncs). Skip the create commands. For the Applications you own, run `sync_dependency agent-sandbox` then `sync_dependency openshell-gateway`. Repeat each readiness check before proceeding. Verify the same identities, readable Gateway state and marker, then send a fresh Agent request. The OpenShell certificate hook can run again. Investigate any unexpected key or certificate change before continuing.
- **Upgrade.** Back up storage and keys. Follow [OpenShell recovery precautions](eks-openshell-setup.md#openshell-gateway-upgrade-recovery). Update each dependency Application you own from its reviewed file, starting with Agent Sandbox. Repeat the sync and readiness checks before proceeding. For OCC settings or interrupted worker activation, use [your saved session](quickstart-session.md#update-and-recover-the-installation). For a [coordinated release](production-upgrade.md), substitute `oce-system`, the private context and kubeconfig, and verified `$RUN_DIR/values.json` and `$RUN_DIR/installation.yaml` throughout baseline, upgrade and recovery. Retain the separate evidence directory through any pause and resume.
- **Recover.** Stop concurrent syncs. Preserve failed Jobs and receipts before another attempt. For an interrupted install, [inspect the original receipt](production-handoff.md#resume-an-installation-in-progress). For a partial upgrade, follow [upgrade recovery](production-upgrade-recovery.md). A Git revert cannot restore a database or a volume.

## Remove the example

These steps cover the standalone Applications created above. Check every consumer before changing or deleting resources. If a parent Application or ApplicationSet manages a child, stop here. Have its owner prevent automatic deletion and recreation, inspect finalizers and verify how resources will be retained before changing the parent.

1. Delete your Agent while OCC is running. Leave reused dependencies, namespaces, keys, policies and storage with their owners.
2. Review the platform cleanup commands individually. Remove only your OCC Helm release and its dedicated resources. **Skip the OpenShell Helm uninstall and the check that the release is absent.** A release with that name may belong to another team.
3. For each standalone Application you created, use non-cascading deletion (`argocd app delete <app> --cascade=false`). This keeps the resources for individual review. Retire dedicated OpenShell resources before Agent Sandbox. Preserve shared CRDs, claims, databases and matching keys until their owners approve disposal.
