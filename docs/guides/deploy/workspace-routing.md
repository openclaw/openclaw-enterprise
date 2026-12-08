# Configure private Agent workspace routing

Manage Agent workspace files through OCC and Console using private routing.
Use these steps during [production installation](production-installation.md#prepare-workspace-access),
before installing the chart. Retain its protected Helm values, Installation YAML
and Kubernetes context. EKS also needs
[strict mode](eks-openshell-setup.md#enable-console-workspace-files).

OCC API/worker Pods must share the private Envoy Service's cluster; OCC in
Compose needs [hybrid routing](local-compose-kubernetes.md). Enabling a Helm
value alone does not connect a Compose API to the private Service.
The chart defaults to `gatewayRouting.enabled: true`. Prepare the
[requirements](#requirements), service-key Secret, Helm values, and [proxy trust](#configure-native-gateway-authentication) before deploying.
Helm validates required names, not controller readiness. Console starters omit
Driver-owned authentication.

## Runtime prerequisite for separate storage

Dedicated Codex requires private routing, native node enrollment and matching
OpenClaw workspace changes in Gateway/Harness images, including plugin attachments.
[Storage integration #76](https://github.com/openclaw/openclaw-enterprise/issues/76)
tracks the current runtime PRs and remaining limits. The Codex plugin must include
the matching attachment changes. Compute rejects dedicated runtime versions
without routing or an enrollment client before provisioning workloads.

These prerequisites describe the [Kubernetes Codex implementation](../../reference/drivers/kubernetes-compute/storage-and-credentials.md#shared-contracts-and-the-codex-implementation).
They do not establish support for a dedicated OpenClaw remote worker. Embedded
Harnesses also support direct access.

Build Gateway/Harness images from [pinned runtime sources](../../../deploy/runtime/README.md);
controller updates do not update installed images. Verify enrollment, workspace
access and a real model turn before accepting deployment.

## Agent workspace files

OCC manages `AGENTS.md`, `SOUL.md`, `IDENTITY.md` and `USER.md` at
`wss://<hostname>/namespaces/<namespaceId>/agents/<agentId>`.
Compute creates each HTTPRoute; new Agents need no endpoint map or API restart.
See [routing ownership, credentials and TLS](../../reference/gateway-routing.md).

### Requirements

Provide Kubernetes enforcing NetworkPolicies,
[Envoy Gateway](https://gateway.envoyproxy.io/docs/tasks/quickstart/),
Gateway API and Envoy Gateway CRDs, [cert-manager](https://cert-manager.io/docs/installation/)
and its CRDs, and an Envoy GatewayClass. Before installing OCE, confirm the CRDs
are Established, both controllers are ready, and the GatewayClass is Accepted.

**Check the controller releases before installation.** The earlier OCE evaluation
used Envoy Gateway 1.6.7. In `ControllerNamespace` mode, a principal who can
create both `Gateway` and `EnvoyProxy` objects can gain cluster-wide Secret
access on affected releases. Use a supported release with the
[upstream fix](https://github.com/envoyproxy/gateway/security/advisories/GHSA-gmx8-fhfh-mgjx)
(first shipped on the 1.8 and 1.9 lines in 1.8.5 and 1.9.2). Restrict who can
write those resources, including through GitOps. Pinning the Envoy **proxy**
image alone leaves the controller unchanged.

Choose a [cert-manager release that supports your Kubernetes version](https://cert-manager.io/docs/releases/).
Verify the controller and proxy combination on your cluster, including the
generated Service name, listener ports, trusted proxy addresses and a workspace
request.

Operate these controllers separately. The chart defaults create
a namespaced SelfSigned Issuer, root CA Certificate, CA Issuer, shared Gateway,
ClusterIP EnvoyProxy and API-key SecurityPolicy; cert-manager generates certificates.
The default has no public listener. Chart operators need infrastructure permissions;
the OCC API does not.

The chart gives Envoy a stable Service name; Pod DNS search resolves its `.svc`
hostname, which the certificate and Compute routes share
([endpoint and route](../../reference/gateway-routing.md#endpoint-and-route)).

### Explicit opt-out

For embedded Harnesses with direct access, set `gatewayRouting.enabled: false`,
`agentNativeAdmin.enabled: false`, and `gatewayRouting.public.domains: []`
in manual Helm values. Omit the Installation Compute `gatewayRouting` settings
and configure [direct `network.gatewayClients` peers](../../reference/drivers/kubernetes-compute/networking-and-isolation.md#networking).

This omits private routing resources and key mounts. Dedicated Harness enrollment,
OCC workspace files, native admin UI, and sandbox preview routing are unavailable.
Installation profiles always enable routing; use manual YAML for this opt-out.

### Configure private routing

Use the dedicated kubeconfig and reviewed context from production installation
for every command below:

```sh
export KUBECONFIG="$KUBECONFIG_FILE"
kubectl config use-context "$CONTEXT"
```

Create a dedicated service key with no trailing newline, then create its Secret
in the controller namespace. Keep the key in the protected input directory from
the production installation, outside Git. If the Installation already has a
service-key Secret, reuse it; follow the
[rotation procedure](#rotate-the-service-key-and-certificates) to change a live key:

```sh
umask 077
test -e "$OCC_INPUT_DIRECTORY/gateway-api-key" || \
  python3 -c 'import secrets; print(secrets.token_hex(32), end="")' \
    > "$OCC_INPUT_DIRECTORY/gateway-api-key"
kubectl -n openclaw-system create secret generic occ-private-gateway-key \
  --from-file=occ="$OCC_INPUT_DIRECTORY/gateway-api-key"
```

Add the following to the existing Helm values. This example uses release
`oce` in `openclaw-system`; no hostname, issuer, or CA Secret is required:

```yaml
gatewayRouting:
  enabled: true
  gatewayClassName: eg
  private:
    apiKeySecretName: occ-private-gateway-key
```

Helm owns routing. **Omit `drivers.compute.configuration.gatewayRouting`
from the Installation**, even when routing is disabled. If your current files
repeat the Gateway settings, [convert both files](gateway-routing-upgrade.md)
before upgrading.

By default, Helm creates `<release>-agent-gateways` in the release namespace.
OCC derives its [Service hostname](../../reference/gateway-routing.md#endpoint-and-route).
Verify that the Service forwards `private.listenerPort` (443) to the
[derived Envoy Pod port](../../reference/gateway-routing.md#routing-configuration)
(10443). For a different client port, set
`private.endpointPort` and arrange private forwarding to the listener.

To use an existing issuer instead of creating a CA, set
`gatewayRouting.private.issuerRef.name`, with `kind` (default `ClusterIssuer`) and
`group` (default `cert-manager.io`). If OCC needs additional trust for that
issuer, create a Secret containing only the public CA bundle and set both
`gatewayRouting.private.caSecretName` and `gatewayRouting.private.caSecretKey`. Leave both empty when Node
already trusts the issuing CA. Explicit CA trust requires an explicit issuer;
it cannot replace the chart's generated CA bundle in automatic mode.
Root and leaf certificate outputs must use different Secrets, separate from
Installation, database, auth, provider, and service-key Secrets. An external
CA trust bundle must also remain separate from those credentials and the leaf
TLS Secret; it may share a Secret with the database and repository CA settings.

For custom DNS or two clusters, set `gatewayRouting.private.hostname`.
Use a lowercase DNS name that resolves to Envoy for OCC and Harness workloads.
The issuer must cover that name.

The chart's `tenantGatewayPort` must match Compute's `network.gatewayPort`.
Remove `network.gatewayClients` when enabling routing. Compute derives the
Envoy peer from `gatewayRouting` and rejects explicit gateway clients in this mode.
Retain the Installation's other Compute settings. The worker requires tenant-local
HTTPRoute permissions from the chart's worker role; the API needs no route
writes or gateway Pod/exec access.

### Select the private certificate profile

See the [external-issuer profile and recovery procedure](../../flows/private-gateway-certificate.md#configuration-and-recovery).

### Configure native gateway authentication

These settings configure OCC's machine-identity route. Separate human identities
require an operator-managed authenticated ingress and network access; see the
[human ingress contract](../../reference/drivers/kubernetes-compute/gateway-authentication.md).
Human traffic must not use the machine-identity route. No OCE user account is
required for the separate ingress.

> **Warning: shared human access is for trusted teammates only.** Review the
> [shared-Agent trust boundary](../../reference/drivers/kubernetes-compute/gateway-authentication.md)
> before adding human identities. Removing login access or changing a role does
> not guarantee that accepted work stops. Whether IdP account disablement or
> group-membership removal blocks new admission depends on your ingress's
> token/session revalidation policy; OCE supplies no revocation deadline.

Set the actual Envoy socket source CIDRs in the trusted Installation YAML:

```yaml
drivers:
  compute:
    configuration:
      network:
        gatewayTrustedProxyCidrs:
          - "<actual-proxy-source-cidr>"
```

Keep the existing network settings alongside this field. Replace the placeholder
with CIDRs verified for your cluster; there is no production default. Restart
the API and worker after changing their startup configuration.

Compute renders trusted-proxy authentication, machine
`x-occ-identity: occ-workspace-files`/`operator.admin`, proxy trust and real-IP
fallback. Configurations/Presets may omit these fields; matching values are accepted.
Unsupported authentication or conflicting tenant trust settings fail deployment.
See the [authentication contract](../../reference/drivers/kubernetes-compute/gateway-authentication.md).

For optional operator loopback access, set `gateway.auth.password` to the
environment SecretRef
`{ source: "env", provider: "default", id: "OPENCLAW_GATEWAY_PASSWORD" }`.
Do not use a plaintext password. See [Kubernetes gateway credentials](../../reference/drivers/kubernetes-compute/storage-and-credentials.md#runtime-credentials)
and [verify a model response](../operate/model-verification.md).

Compute refuses native `requiredHeaders` naming `x-forwarded-for` or another header
the route removes. Envoy authenticates the service key, removes it, overwrites the native
identity header, and sets `X-Real-IP` from its direct OCC connection. That
fallback works when OCC and Envoy share a Pod CIDR. Do not fabricate an address
or allow direct workload access to work around an attribution failure.

NetworkPolicy must restrict OCC's native gateway ingress path to those Envoy Pods.
A separate human proxy requires the additional exact-peer policy described in
the [human ingress contract](../../reference/drivers/kubernetes-compute/gateway-authentication.md). The
chart restricts proxy ingress to OCC API/worker Pods and Harness Pods in attached
tenant namespaces, and permits its required routing
and control-plane traffic. A trusted source CIDR by itself is not sufficient
isolation. Restrict Kubernetes writes to the Gateway, attached HTTPRoutes,
SecurityPolicy, native configuration, and namespace attachment labels to trusted
operators and the scoped worker. Untrusted tenants must not be able to replace
route authentication or attach their own routes.

The chart mounts the service key into the API and worker and sets
`OCC_GATEWAY_API_KEY_PATH`; CA trust follows the
[TLS lifecycle](../../reference/gateway-routing.md#tls-and-certificate-lifecycle).
The Harness receives only its node setup code and the public CA bundle.
The service key is an Installation-wide native administrative
credential; do not reuse a Better Auth signing key or model-provider token.
OCC still checks the human caller's exact Agent `read` or `operate` permission.
Routing-enabled workers also require tenant-local Secret get/create/update/delete
for node enrollment.

### Enable routing for existing Namespaces and Agents

Plan a maintenance window for the gateway restart and Namespace-wide ingress
change. Preserve Agent IDs, Configuration IDs, PVC/PV identities, workspace
contents, session IDs, and model/channel credentials. Back up the current native
Configuration, selected version, protected Helm/Installation inputs, and the
namespace resources before changing them. Check whether other Agents share the
Configuration before replacing its values.

1. Apply the matching Helm values and updated Installation startup Secret using
   the [production installation procedure](production-installation.md). Preserve
   the existing auth/database and routing-key Secrets and generated CA Secrets.
   Upgrades do not require bootstrap credential inputs. Restart both
   API and worker to load the new startup configuration. Wait for the private Gateway, certificates, and policy.
2. For each Agent being routed, request
   `POST /namespaces/:namespaceId/agents/:agentId/deploy` for the same Agent.
   Retain and poll the returned deployment ID. Do not recreate the Agent or
   retire its current version before successful cutover: its PVCs belong to
   that Agent and must survive the gateway replacement.
3. Reconcile existing ready Namespaces as described below. Agent activation
   alone is not proof that its HTTPRoute is accepted or files are accessible.

Namespace provisioning creates the routing attachment label and
`allow-gateway-ingress` policy. A ready Namespace is skipped by Namespace
lifecycle reconciliation; deploying another Agent revision does not rewrite
those resources. There is no public Namespace repair endpoint. A cluster
operator must reconcile these two fields for existing ready Namespaces.
This changes ingress for **every gateway in that Namespace**; coordinate the
cutover with its other Agents and preserve unrelated policies and labels.

Select the Gateway's physical Kubernetes namespace, distinct from its OCC
Namespace ID: the Agent's tenant namespace, or for dedicated execution in the
two-cluster profile, its `oce-gateways-<hash>` namespace in the control cluster.
The commands below use
`GATEWAY_NAMESPACE` for that target. This repairs routing on an already placed
Gateway; it does not migrate a Gateway or move its PVC between namespaces. The following uses the same Gateway name/namespace as the examples
above, `jq`, and the protected directory from production installation:

```sh
set -e
export GATEWAY_NAMESPACE='<existing-gateway-kubernetes-namespace>'
export NAMESPACE_ID='<existing-occ-namespace-id>'
ROUTING_BACKUP="$(mktemp -d "$OCC_INPUT_DIRECTORY/workspace-routing.XXXXXX")"
export ROUTING_BACKUP
kubectl get namespace "$GATEWAY_NAMESPACE" -o json > "$ROUTING_BACKUP/namespace.json"
kubectl -n "$GATEWAY_NAMESPACE" get networkpolicy allow-gateway-ingress -o json \
  > "$ROUTING_BACKUP/ingress.json"
kubectl -n openclaw-system get gateway oce-agent-gateways -o json \
  > "$ROUTING_BACKUP/gateway.json"
jq -e --arg id "$NAMESPACE_ID" \
  '(.metadata.labels["openclaw.dev/namespace"] == $id or .metadata.labels["openclaw.dev/gateway-namespace"] == $id) and
   .metadata.annotations["openclaw.dev/namespace-id"] == $id' \
  "$ROUTING_BACKUP/namespace.json"
jq -e --arg id "$NAMESPACE_ID" \
  '.metadata.labels["openclaw.dev/namespace"] == $id and
   .metadata.annotations["openclaw.dev/namespace-id"] == $id and
   .metadata.labels["app.kubernetes.io/managed-by"] == "openclaw-enterprise" and
   .spec.podSelector.matchLabels["openclaw.dev/workload-role"] == "gateway"' \
  "$ROUTING_BACKUP/ingress.json"
ROUTING_LABEL="$(jq -er '.spec.listeners[] | select(.name == "https") |
  .allowedRoutes.namespaces.selector.matchLabels["openclaw-enterprise.io/gateway"]' \
  "$ROUTING_BACKUP/gateway.json")"
export ROUTING_LABEL
```

Continue only if the ownership and gateway selector checks succeed. Inspect
all additive NetworkPolicies; stop if another policy would still admit untrusted callers.
Generate patches that preserve other fields and reject concurrent resource
changes. Match the port to Compute `network.gatewayPort` if it differs from
`8080`, and adjust the Gateway names/namespaces together if customized:

```sh
jq '{metadata: {resourceVersion: .metadata.resourceVersion}, spec: {ingress: [{
  from: [{namespaceSelector: {matchLabels: {
    "kubernetes.io/metadata.name": "envoy-gateway-system"
  }}, podSelector: {matchLabels: {
    "gateway.envoyproxy.io/owning-gateway-namespace": "openclaw-system",
    "gateway.envoyproxy.io/owning-gateway-name": "oce-agent-gateways"
  }}}], ports: [{protocol: "TCP", port: 8080}]
}]}}' "$ROUTING_BACKUP/ingress.json" > "$ROUTING_BACKUP/ingress-patch.json"
jq --arg label "$ROUTING_LABEL" '{metadata: {
  resourceVersion: .metadata.resourceVersion,
  labels: {"openclaw-enterprise.io/gateway": $label}
}}' "$ROUTING_BACKUP/namespace.json" > "$ROUTING_BACKUP/namespace-patch.json"
kubectl -n "$GATEWAY_NAMESPACE" patch networkpolicy allow-gateway-ingress \
  --type=merge --patch-file="$ROUTING_BACKUP/ingress-patch.json"
kubectl patch namespace "$GATEWAY_NAMESPACE" \
  --type=merge --patch-file="$ROUTING_BACKUP/namespace-patch.json"
```

The policy replaces the old direct OCC API peer with the driver's Envoy peer;
it does not add a second ingress path. Require the target selector to remain
`openclaw.dev/workload-role: gateway`. If either patch conflicts, reread and
review both live resources before regenerating it. Keep the backup for recovery;
restore native authentication, Helm routing, and Namespace policy as a
coordinated change rather than mixing old and new authentication paths.

### Verify routing and file access

After applying the Helm and Installation changes, check the resources:

```sh
kubectl -n openclaw-system get gateway oce-agent-gateways -o yaml
kubectl -n openclaw-system get issuer,certificate,securitypolicy
kubectl -n "${GATEWAY_NAMESPACE:?select the Agent Gateway target}" get httproute
```

Wait for the Gateway to report `Accepted` and `Programmed`, the certificate to
report `Ready`, and the security policy and Agent HTTPRoute to report
`Accepted`. Check that a missing or invalid service key and a spoofed identity
header cannot reach native administration.

Verify [workspace API](../../reference/agents.md#workspace-files)/Console access
with an existing file: save a harmless change, discard another unsaved edit and
reload. Confirm the Agent reads the saved change in a fresh native session.
Restore original contents and compare hashes. The API cannot delete files:
create none unless you can restore their absence. After uncertain writes, read
before retrying. Verify existing PVC identities, sessions and channels after cutover.

### Rotate the service key and certificates

**Service key.** OCC rereads the key per operation without restarting.

1. Keep `occ` unchanged. Add the new key under another client ID in the Envoy Secret.
2. Once Envoy accepts it, set `occ` to it and keep the previous key under another ID.
3. Verify the file at `OCC_GATEWAY_API_KEY_PATH` matches the new key in every API
   and worker Pod without displaying either key. Requests can succeed with either.
4. Remove the old key. Confirm Envoy rejects it and accepts the new key.
   Read a workspace file through OCC.

**Renewal.** The generated ten-year root reuses its key. The leaf lasts 90 days.
cert-manager renews both 30 days before expiry. Leaf renewal under the trusted
CA needs no restart.

**CA rollover.** Back up the signing Secret. A separate trust bundle requires an
[explicit issuer](../../reference/gateway-routing.md#tls-and-certificate-lifecycle).
It replaces the listener issuer and removes the chart’s generated issuers
and root Certificate. Stage trust first or plan downtime.

1. Serve the old chain through an independent issuer. Select both roots with
   `gatewayRouting.private.caSecretName` and `gatewayRouting.private.caSecretKey`.
2. Replace API and worker Pods. API replacement rebuilds [IdP trust](oidc-sign-in.md#trust-a-private-idp-ca).
   Once they load the bundle, [deploy new versions](../topics/agent-revisions.md#update-and-deploy)
   of affected Agents through OCC. Confirm each new workspace node trusts the intended roots.
3. Switch Envoy’s certificate. Verify fresh OCC and authenticated Harness connections.
4. Remove the old root once no chain needs it. Repeat step 2 and connection checks.

OCC uses the service key over WSS with CA and hostname verification.
The pinned native client has no mTLS client-certificate option.

### Troubleshooting

Diagnose [upstream 403](../operate/local-setup-troubleshooting.md#gateway-connections-return-403-after-an-envoy-pod-replacement).

| Symptom                                                           | What to check                                                                                                                                                                                            |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `503 DEPENDENCY_UNAVAILABLE`                                      | Check routing, the service key, Compute Driver support and connectivity to Envoy and the native gateway. A separate workspace node may be reconnecting. The Docker Driver lacks workspace routing.       |
| HTTPRoute reports `Accepted=False` with `NotAllowedByListeners`   | Compare the Gateway listener's namespace selector with the labels on the HTTPRoute's physical namespace. Follow [existing Namespace reconciliation](#enable-routing-for-existing-namespaces-and-agents). |
| HTTPRoute is accepted but the backend is unreachable              | Check the Envoy and tenant NetworkPolicies together, including their selectors and translated ports.                                                                                                     |
| `404 NOT_FOUND` and `The requested workspace file was not found.` | The native file is missing. Do not create or overwrite it just to clear the Console notice.                                                                                                              |
| `503 UNKNOWN_OUTCOME` after a write                               | Read the file and compare it with the intended write; if it matches, do not retry. If you cannot read it yet, wait or ask someone with Agent `read` permission. OCC does not replay the write.           |

The [Agents reference](../../reference/agents.md#workspace-files) lists file
limits and permissions. The [Kubernetes testing guide](../../testing/kubernetes.md#kubernetes-model-turns-and-secrets)
describes integration evidence.
