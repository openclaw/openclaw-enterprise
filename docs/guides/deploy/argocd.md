# Deploy OCE with Argo CD

Use this example on a fresh evaluation cluster. Argo CD installs Agent Sandbox and OpenShell from Git. The OpenClaw Control Plane (OCC) CLI installs the OCE chart and coordinates later upgrades. Each Kubernetes object has one owner.

| Install in order                                                           | Owner          | Wait for                                       |
| -------------------------------------------------------------------------- | -------------- | ---------------------------------------------- |
| [Agent Sandbox 0.5.2](../../../deploy/examples/argocd/agent-sandbox.yaml)  | Argo CD        | Sandbox API, controller and conversion webhook |
| [OpenShell 0.1.11](../../../deploy/examples/argocd/openshell-gateway.yaml) | Argo CD        | Gateway, storage and client certificates       |
| [OCE chart](../../../deploy/helm/openclaw-enterprise/Chart.yaml)           | `occ` and Helm | Installation, API, private routing and worker  |

**Why keep a Helm release?** [Argo CD renders Helm templates on every sync](https://argo-cd.readthedocs.io/en/stable/user-guide/helm/#helm-hooks). The default OCE chart renders a fresh database check and administrator bootstrap on install. Pointing Argo at that chart with the defaults can replace the original Job and repeat both checks. The OCC upgrade command needs Helm history to stop writers, check migrations and recover an interrupted release.

## Prepare the cluster

Start with [Amazon EKS](eks-openshell-setup.md) or [Kubernetes](kubernetes-setup.md). Use the same protected Bash session, private kubeconfig, release checkout and network checks throughout. The example takes over the **Agent Sandbox and OpenShell installation steps** in those guides. Skip their manual installs. If either dependency already has an owner, keep that owner and verify readiness instead of applying its Application.

- Prepare PostgreSQL, storage, enforced network policy, cert-manager, Gateway API and Envoy Gateway with an accepted `eg` GatewayClass. On EKS, check [service port and egress restrictions](eks-openshell-installation.md#check-network-policy-coverage). For k3d use a disposable cluster and test storage. Local success cannot establish EKS isolation.
- Use an Argo CD instance on the target cluster and a matching, authenticated `argocd` CLI. The example targets Argo CD 3.6.4, namespace `argocd`. Restrict changes and sync access to trusted platform operators. Both dependency charts grant cluster permissions.
- Create or select a project named `oce` that permits the two source repositories and the two destination namespaces. Allow the charts' cluster roles, bindings and custom resource definitions (CRDs). Review other owners before installing. The Sandbox chart includes **four cluster-wide CRDs**, even with extensions off. If another team owns the CRDs, verify compatible versions and set `spec.source.helm.skipCrds: true`.
- Have the infrastructure owner prepare `agent-sandbox-system` and `oce-system` once. Keep those names. The Sandbox conversion webhook and OpenShell certificates depend on them. Allow controller DNS and API access, API server access to the webhook on Pod port 9443, and the OpenShell certificate Job's DNS and API traffic before the first sync.

Copy the [project](../../../deploy/examples/argocd/project.yaml) and the two Applications into your deployment repository. Review changes there. Keep the Application names equal to the chart release names so tracking labels match selectors. Apply each file from the reviewed commit when its prerequisites are ready. Both Applications use manual full syncs. Leave automatic pruning off.

### Adjust the values

Edit `spec.source.helm.valuesObject` in each file.

| Setting          | What to check                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Placement        | Both controllers select `oce-role: control`. Match your node labels. The certificate Job schedules separately. Keep Agent workloads on their own pool.                                                                                                                                                                                                                                |
| Storage and DNS  | Set OpenShell `server.dataStorageClass` to your class, such as `encrypted-gp3` on EKS or `local-path` for a disposable k3d cluster. Update the full server DNS name and Sandbox `controller.clusterDomain` if the domain differs from `cluster.local`.                                                                                                                                |
| Private registry | Mirror the Sandbox controller under an immutable `v0.5.2` tag and set `image.repository`. The chart also uses the tag as a label. For OpenShell set registry, repository and verified destination digest for `gateway`, `sandboxRuntime` and `supervisor`. Give every eligible node pull access, including nodes that run Jobs. See [private registries](private-registry-images.md). |
| OCE version      | Use [matching controller and runtime digests](published-images.md), chart and CLI from one release. Keep the reviewed source commit and nonsecret values in Git. Store credentials, receipts and cluster-specific private files separately.                                                                                                                                           |

## Sync Agent Sandbox

Set `APPS` to the directory with your reviewed files. For a new project, create it once. If your platform team already manages the project, skip the create command. Verify that the Argo CLI points at the instance on the same cluster as `CONTEXT`.

```bash
k=(kubectl --kubeconfig "${KUBECONFIG:?}" --context "${CONTEXT:?}")
"${k[@]}" create -f "${APPS:?}/project.yaml"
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
  jq -e 'any(.items[].endpoints[]; .conditions.ready == true)'
```

Match the synced revision to the Application’s pinned commit. The controller maintains the webhook CA. Preserve it across syncs. After an Agent creates a Sandbox, read the same object through both served API versions to exercise conversion. Resolve errors before relying on the webhook.

## Sync OpenShell

Provision a stable Secret named `openshell-kek` in `oce-system` through your secret manager. Its `key-encryption-key` field must contain the **base64 text of 32 random bytes** after Kubernetes decodes the field. Back it up with the Gateway database. The stock chart can generate a different key on each offline render. The example references the external key through `server.credentialStorage.existingSecret`.

```bash
"${k[@]}" -n oce-system get secret openshell-kek -o name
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

Finish the cluster checks in your setup guide. On EKS, run [prerequisite diagnosis](eks-openshell-setup.md#check-the-prepared-resources) with the installed controller names. In step 2 of [EKS installation](eks-openshell-installation.md#2-install-openshell-and-bootstrap-occ) or [Kubernetes setup](kubernetes-setup.md#2-install-openshell-and-bootstrap-occ), set `CLUSTER_DOMAIN` and continue at **Prepare OCC after OpenShell is ready**. On GitHub, open `docs/snippets/openshell-quickstart/cluster-installation.md` in the same checkout.

The guide builds the Installation and Helm values from the live Gateway address and your network inventory. Review them before running `occ installation install`. Let the CLI create the bootstrap Secret once and preserve the owner files it writes. Supply database URLs, CA, authentication and routing keys outside Git. Leave the live Installation Secret under the release operator's control.

Finish the routing and Namespace steps before [deploying an Agent](deploy-first-agent.md). The worker starts at zero until the operator records the actual trusted proxy addresses.

## Repeat, upgrade or recover

- **Repeat a sync.** Record both Application revisions, the Helm revision, Installation ID, initialization Job UID and an Agent workspace marker. Run both full dependency syncs again. Verify the same identities, readable Gateway state and marker, then send a fresh Agent request. The OpenShell certificate hook can run again. Investigate any unexpected key or certificate change before continuing.
- **Upgrade.** Review each dependency separately in the same order. Back up storage and keys. Follow [OpenShell recovery precautions](eks-openshell-setup.md#openshell-gateway-upgrade-recovery). For OCC, follow [configuration changes](production-installation-changes.md) or the [coordinated release procedure](production-upgrade.md). Keep the original evidence directory through any migration pause and resume.
- **Recover.** Stop concurrent syncs. Preserve failed Jobs and receipts before another attempt. For an interrupted install, [inspect the original receipt](production-handoff.md#resume-an-installation-in-progress). For a partial upgrade, follow [upgrade recovery](production-upgrade-recovery.md). A Git revert cannot restore a database or a volume. Keep shared CRDs, namespaces, claims and keys during cleanup.
