# Deploy OCE with Argo CD

If your cluster already has Agent Sandbox, OpenShell and the routing controllers,
start with the [single OCE chart in Argo CD](argocd-control-plane.md). That
experiment supports a fresh installation and configuration changes at the same
release. For coordinated schema and image upgrades, keep the OpenClaw Control
Plane (OCC) CLI in charge of the Helm release.

On a fresh evaluation cluster, install in this order.

1. Sync [Agent Sandbox 0.5.2](../../../deploy/examples/argocd/agent-sandbox.yaml). Wait for its API and conversion webhook.
2. Sync [OpenShell 0.1.11](../../../deploy/examples/argocd/openshell-gateway.yaml). Check the Gateway, storage and client certificates.
3. Install the [OCE chart](../../../deploy/helm/openclaw-enterprise/Chart.yaml). Choose one owner, either Argo CD or `occ`.

**Why keep a Helm release?** [Argo CD renders Helm templates on every sync](https://argo-cd.readthedocs.io/en/stable/user-guide/helm/#helm-hooks). The default OCE chart renders a fresh database check and administrator bootstrap on install. Pointing Argo at that chart with the defaults can replace the original Job and repeat both checks. The OCC upgrade command needs Helm history to stop writers, check migrations and recover an interrupted release.

## Prepare the cluster

Start with [Amazon EKS](eks-openshell-setup.md) or [Kubernetes](kubernetes-setup.md). Keep the protected Bash session, private kubeconfig and release checkout. Make two changes to the prerequisites.

- Skip the manual installs of Agent Sandbox and OpenShell. If either already has an owner, keep that owner. Skip that Application and verify the existing service.
- For direct Argo ownership, supply the bootstrap Secret yourself. For CLI installation, leave `occ-bootstrap-credentials` absent for the CLI to create. If you run the CLI with [both bootstrap credentials](production-installation-preparation.md#optional-supply-bootstrap-credentials), pass `--bootstrap-credentials=existing` to `occ installation install` and use your matching owner files. After an interrupted attempt, [inspect the original receipt](production-handoff.md#resume-an-installation-in-progress) first.

Check these cluster requirements before syncing.

- Prepare PostgreSQL, storage, enforced network policy, cert-manager, Gateway API and Envoy Gateway with an accepted `eg` GatewayClass. On EKS, check [service port and egress restrictions](eks-openshell-installation.md#check-network-policy-coverage). For k3d use a disposable cluster and test storage. Local success cannot establish EKS isolation.
- Use an Argo CD instance on the target cluster and a matching, authenticated `argocd` CLI. The example targets Argo CD 3.6.4, namespace `argocd`. Restrict changes and sync access to trusted platform operators. Both dependency charts grant cluster permissions.
- Use the example project or an equivalent policy. Review the cluster roles, bindings and custom resource definitions (CRDs). **If another team owns the Sandbox APIs or conversion webhook, skip the entire Agent Sandbox Application.** Its controller patches the conversion service and CA on all four webhook CRDs, even if you skip rendering CRDs. Leave extensions unused in this example.
- Prepare `agent-sandbox-system` and `oce-system` once before syncing. Both Applications leave namespace creation off. Keep the names and the `cluster.local` DNS domain. The webhook, Gateway callback and certificates depend on them.
- Allow DNS and Kubernetes API traffic for both controllers and the OpenShell certificate Job. In `oce-system`, select `app.kubernetes.io/instance=openshell-gateway` with `app.kubernetes.io/name=openshell` for the Gateway or `openshell-certgen` for the Job. Permit both sides of OCC API and worker traffic to the Gateway on TCP 8080. Neither Application installs these policies.
- Allow API server access to the Sandbox webhook. On EKS, verify the Service port 443 to Pod port 9443 mapping with your policy engine. Check actual conversion and permitted and denied connectivity before relying on isolation.

Copy the [project](../../../deploy/examples/argocd/project.yaml) and the two Applications into your deployment repository. Review changes there. Keep the Application names equal to the chart release names so tracking labels match selectors. Apply each file from the reviewed commit when its prerequisites are ready. Both Applications use manual full syncs. Leave automatic pruning off.

### Adjust the values

Edit `spec.source.helm.valuesObject` in each file.

- **Placement.** Match `oce-role: control` to your nodes. The certificate Job schedules separately. Keep Agent workloads on their own pool.
- **Storage.** Set OpenShell `server.dataStorageClass`, for example `encrypted-gp3` on EKS or `local-path` for disposable k3d storage.
- **Private registry.** Mirror the Sandbox controller with immutable tag `v0.5.2` and set `image.repository`. The chart also uses the tag as a label. Set the registry, repository and verified destination digest for each OpenShell image (`gateway`, `sandboxRuntime`, `supervisor`). Check [pull access](private-registry-images.md) on every eligible node.
- **OCE version.** Use [matching controller and runtime digests](published-images.md), chart and CLI from one release. Keep reviewed pins and nonsecret values in Git. Store credentials, receipts and private cluster files separately.

## Sync Agent Sandbox

Define `k` even if you reuse a dependency. Set `APPS` to the directory with your reviewed files. Create the project once unless your platform team already manages it. Verify that the Argo CLI points at the instance on the same cluster as `CONTEXT`.

```bash
k=(kubectl --kubeconfig "${KUBECONFIG:?}" --context "${CONTEXT:?}")
"${k[@]}" create -f "${APPS:?}/project.yaml"
```

For a new Sandbox installation, run the full sync.

```bash
"${k[@]}" get namespace agent-sandbox-system -o name
"${k[@]}" apply -f "$APPS/agent-sandbox.yaml"
argocd app sync agent-sandbox
argocd app wait agent-sandbox --operation --sync --health --timeout 600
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

Match the synced revision to the Application's pinned commit. The controller maintains the webhook CA. Preserve it across syncs. After an Agent creates a Sandbox, read the same object through both served API versions to exercise conversion. Resolve errors before relying on the webhook.

## Sync OpenShell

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
"${k[@]}" apply -f "$APPS/openshell-gateway.yaml"
argocd app sync openshell-gateway
argocd app wait openshell-gateway --operation --sync --health --timeout 600
"${k[@]}" -n oce-system rollout status statefulset/openshell-gateway --timeout=5m
"${k[@]}" -n oce-system get pvc
"${k[@]}" -n oce-system get secret openshell-server-tls openshell-client-tls \
  openshell-jwt-signing-key -o name
```

Match the synced revision to the pinned commit and confirm a bound data claim. If rendering reports a missing Sandbox API, check discovery on the destination and hard-refresh the Application. Keep the chart preflight enabled. A sync wave inside a single render cannot make a missing API discoverable.

## Install OCC once

For [direct Argo CD ownership](argocd-control-plane.md), continue there and skip the remaining Helm steps.

Finish the cluster checks in your setup guide. You can omit `OPENSHELL_CHART`, `SANDBOX_REGISTRY` and `SANDBOX_REPOSITORY` when Argo CD manages OpenShell. On EKS, run [prerequisite diagnosis](eks-openshell-setup.md#check-the-prepared-resources) with the installed controller names. In step 2 of [EKS installation](eks-openshell-installation.md#2-install-openshell-and-bootstrap-occ) or [Kubernetes setup](kubernetes-setup.md#2-install-openshell-and-bootstrap-occ), set `CLUSTER_DOMAIN` and continue at **Prepare OCC after OpenShell is ready**. On GitHub, open `docs/snippets/openshell-quickstart/cluster-installation.md` in the same checkout.

The guide builds the Installation and Helm values from the live Gateway address and your network inventory. Review them before running `occ installation install`. Let the CLI create the bootstrap Secret once and preserve the owner files it writes. Supply database URLs, CA, authentication and routing keys outside Git. Leave the live Installation Secret under the release operator's control.

Finish the routing and Namespace steps before [deploying an Agent](deploy-first-agent.md). The worker starts at zero until the operator records the actual trusted proxy addresses.

## Repeat, upgrade or recover

- **Repeat a sync.** After worker activation, record both Application revisions, the Helm revision, Installation ID, current initialization Job UID and an Agent workspace marker. Run both full dependency syncs again. Verify the same identities, readable Gateway state and marker, then send a fresh Agent request. The OpenShell certificate hook can run again. Investigate any unexpected key or certificate change before continuing.
- **Upgrade.** Review each dependency separately in the same order. Back up storage and keys. Follow [OpenShell recovery precautions](eks-openshell-setup.md#openshell-gateway-upgrade-recovery). For OCC settings or interrupted worker activation, use [your saved session](quickstart-session.md#update-and-recover-the-installation). For a [coordinated release](production-upgrade.md), substitute `oce-system`, the private context and kubeconfig, and verified `$RUN_DIR/values.json` and `$RUN_DIR/installation.yaml` throughout baseline, upgrade and recovery. Retain the separate evidence directory through any pause and resume.
- **Recover.** Stop concurrent syncs. Preserve failed Jobs and receipts before another attempt. For an interrupted install, [inspect the original receipt](production-handoff.md#resume-an-installation-in-progress). For a partial upgrade, follow [upgrade recovery](production-upgrade-recovery.md). A Git revert cannot restore a database or a volume.

## Remove the example

Delete the Agent first. In the platform cleanup, keep the OCC, listener and policy steps. Skip `helm uninstall openshell-gateway` and its Helm verification when Argo owns OpenShell. Retire OpenShell before Agent Sandbox, after checking all consumers. Remove the Application definitions from any parent first. Use non-cascading deletion (`argocd app delete <app> --cascade=false`) to retain resources for individual review. Cascading deletion can remove shared CRDs and their instances. Preserve namespaces, claims, databases and matching keys until their owners approve disposal.
