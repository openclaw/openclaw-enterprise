# OCE deployment on OpenShift

Deployment assets for running OpenClaw Enterprise (OCE) and its OpenClaw
Control Plane (OCC) on Red Hat OpenShift, including the OpenShell gateway, the
OpenShell dashboard, an authenticated Control UI Route, and Keycloak-backed
team-claw identities for Codex Agents.

These assets are opinionated for OpenShift. The OCE Helm chart, CLI, database
migrations, and upgrade workflow remain the supported installation path; this
directory adapts them for OpenShift.

This is a development deployment profile, not a production qualification. It is
tested on OpenShift 4.22 with two `linux/amd64` workers, `gp3-csi` storage, the
Red Hat cert-manager Operator, and the certified Crunchy Data PostgreSQL
Operator.

## Before you begin

- Cluster administrator access to the target OpenShift cluster, using the
  current kubeconfig context.
- OpenShift 4.22 or later, with at least two ready `amd64` nodes.
- A CNI that enforces NetworkPolicies, and a block-backed RWO storage class.
- The tool versions pinned by the repository's `mise.toml`, installed with
  `mise install`. `jq`, Git, OpenSSL, `curl`, and `envsubst` come from the
  workstation.
- The OCE workspace dependencies installed in `OCE_CHECKOUT` with
  `pnpm install --frozen-lockfile`.
- A clean OCE checkout for the release you deploy; use this clone for mainline.

Create a private input directory outside every checkout. Keep kubeconfigs,
passwords, rendered overlays, and Secrets there.

```bash
umask 077
export OCE_CHECKOUT=/path/to/openclaw-enterprise
export OCC_INPUT_DIRECTORY="$HOME/.local/state/openclaw-enterprise/rhoai"
install -d -m 700 "$OCC_INPUT_DIRECTORY"
oc config view --raw --minify --flatten > "$OCC_INPUT_DIRECTORY/kubeconfig"
export KUBECONFIG="$OCC_INPUT_DIRECTORY/kubeconfig"
oc whoami --show-server
```

## Layout

| Path                      | Purpose                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `manifests/openshift/`    | Kustomize base stages and `test` overlay: operators, PostgreSQL, admission, OpenShell, control plane, routing. |
| `manifests/dashboard/`    | Keycloak, dashboard and gateway OIDC values, and dashboard network access.                                     |
| `manifests/native-admin/` | OCC admin launcher certificate, issuer, ingress, and network policy.                                           |
| `manifests/widgets/`      | Dashboard widget preview Route and certificate.                                                                |
| `manifests/agents/`       | Agent deployment procedure.                                                                                    |
| `manifests/presets/`      | Installation-wide team Agent Presets and their API, worker, and Job mount patches.                             |
| `scripts/`                | Build, prepare, resolve, validate, and team-login helpers; see [SCRIPTS.md](SCRIPTS.md).                       |
| `tests/`                  | Offline tests for the scripts.                                                                                 |

The Kustomize stages are documented in
[manifests/openshift/README.md](manifests/openshift/README.md). The dashboard
and Keycloak procedure is in
[manifests/dashboard/README.md](manifests/dashboard/README.md).

## Deployment order

Complete the sections in order and wait for readiness between stages.

### 1. Prepare the cluster

Label one worker for the control plane and a different worker for Agent
workloads; the bootstrap Pod, OCC, and Agent runtime all select these labels.

```bash
export CONTROL_NODE='<ready amd64 control node>'
export AGENT_NODE='<different ready amd64 agent node>'
test "$CONTROL_NODE" != "$AGENT_NODE"
oc label node "$CONTROL_NODE" oce-role=control --overwrite
oc label node "$AGENT_NODE" oce-role=agent --overwrite
```

Install cert-manager from the `redhat-operators` catalog and wait for the
certificate API before rendering OCE.

```bash
oc apply -f deploy/rhoai/manifests/openshift/base/operators/cert-manager-operator.yaml
oc -n cert-manager-operator wait \
  --for=jsonpath='{.status.installedCSV}'=cert-manager-operator.v1.20.1 \
  subscription/openshift-cert-manager-operator --timeout=5m
oc wait --for=condition=Established crd/certificates.cert-manager.io --timeout=5m
```

Prepare the private Console Route file with a hostname under the cluster's
ingress domain. Leave the certificate fields empty to use the cluster's default
ingress certificate.

```bash
export CLUSTER_APPS_DOMAIN="$(oc get ingresses.config.openshift.io cluster \
  -o jsonpath='{.spec.domain}')"
export OCC_CONSOLE_HOST="occ.$CLUSTER_APPS_DOMAIN"
install -m 600 deploy/rhoai/manifests/openshift/base/control-plane/console-route.yaml \
  "$OCC_INPUT_DIRECTORY/console-route.yaml"
yq -i '.spec.host = strenv(OCC_CONSOLE_HOST) |
  .spec.tls.termination = "edge" |
  .spec.tls.insecureEdgeTerminationPolicy = "Redirect"' \
  "$OCC_INPUT_DIRECTORY/console-route.yaml"
```

Apply the fixed-UID admission stage. It creates `openclaw-system` and grants
UID/GID 1000 to the Helm ServiceAccounts.

```bash
oc apply -k deploy/rhoai/manifests/openshift/overlays/test/admission
```

### 2. Install OpenShell

Install the pinned Agent Sandbox controller, then the OpenShell gateway chart
with the OpenShift values. The values pin the Red Hat Konflux images published
on `quay.io/opendatahub` and keep the plaintext, single-tenant gateway profile.
Managed-mode qualification runs against agent-sandbox v1.0.3; do not pair the
managed workspace mode with an older controller.

```bash
: "${OCC_INPUT_DIRECTORY:?Set the private input directory}"
install -d -m 700 "$OCC_INPUT_DIRECTORY/openshell-charts"

curl -fL https://github.com/kubernetes-sigs/agent-sandbox/releases/download/v1.0.3/sandbox.yaml \
  -o "$OCC_INPUT_DIRECTORY/agent-sandbox-v1.0.3.yaml"
printf '%s  %s\n' \
  725fafdabe6aac202a89dc57f1cfe0e2e92f3164c8c2bd343fffca52f7039d96 \
  "$OCC_INPUT_DIRECTORY/agent-sandbox-v1.0.3.yaml" | sha256sum -c
oc apply -f "$OCC_INPUT_DIRECTORY/agent-sandbox-v1.0.3.yaml"
oc -n agent-sandbox-system rollout status \
  deployment/agent-sandbox-controller --timeout=5m

# The gateway chart is packaged from the same midstream release as the
# images: the rhaiv line carries chart changes that are not in the upstream
# chart, so pulling the upstream chart would mix lines. The chart is named
# "openshell" from 0.1.9 on (it was "helm-chart" before). Fetch the source
# archive by its immutable commit, not the movable tag, and verify the
# recorded checksum like every other downloaded artifact.
export OPENSHELL_CHART_COMMIT=199442b7f89e2aed9ea6a2a636d46c061e77966e
rm -f "$OCC_INPUT_DIRECTORY/openshell-charts/openshell-0.1.10.tgz"
curl -fL "https://github.com/opendatahub-io/openshell/archive/${OPENSHELL_CHART_COMMIT}.tar.gz" \
  -o "$OCC_INPUT_DIRECTORY/openshell-${OPENSHELL_CHART_COMMIT}.tar.gz" &&
  printf '%s  %s\n' \
    a65a9e8c8cacc8e4f6354e6c108cd7ce6944bd1dc77c43fb8b3b259e93bca506 \
    "$OCC_INPUT_DIRECTORY/openshell-${OPENSHELL_CHART_COMMIT}.tar.gz" |
    sha256sum -c &&
  tar -xzf "$OCC_INPUT_DIRECTORY/openshell-${OPENSHELL_CHART_COMMIT}.tar.gz" \
    -C "$OCC_INPUT_DIRECTORY" "openshell-${OPENSHELL_CHART_COMMIT}/deploy/helm/openshell" &&
  sed -i 's/^version: 0.0.0/version: 0.1.10/; s/^appVersion: "0.0.0"/appVersion: "0.1.10"/' \
    "$OCC_INPUT_DIRECTORY/openshell-${OPENSHELL_CHART_COMMIT}/deploy/helm/openshell/Chart.yaml" &&
  yq -e '.version == "0.1.10" and .appVersion == "0.1.10"' \
    "$OCC_INPUT_DIRECTORY/openshell-${OPENSHELL_CHART_COMMIT}/deploy/helm/openshell/Chart.yaml" &&
  helm package "$OCC_INPUT_DIRECTORY/openshell-${OPENSHELL_CHART_COMMIT}/deploy/helm/openshell" \
    --destination "$OCC_INPUT_DIRECTORY/openshell-charts"

oc create namespace openshell-system --dry-run=client -o yaml | oc apply -f -
oc apply -f deploy/rhoai/manifests/openshift/base/openshell/openshell-gateway-network-policy.yaml
oc apply -f deploy/rhoai/manifests/openshift/base/openshell/control-plane-openshell-egress.yaml
helm upgrade --install openshell-gateway \
  "$OCC_INPUT_DIRECTORY/openshell-charts/openshell-0.1.10.tgz" \
  --namespace openshell-system \
  -f deploy/rhoai/manifests/openshift/openshell-gateway-values.yaml \
  --wait --timeout 7m

oc -n openshell-system rollout status statefulset/openshell-gateway --timeout=3m
oc -n openshell-system get pod openshell-gateway-0 \
  -o jsonpath='{.metadata.annotations.openshift\.io/scc}{"\n"}'
oc -n openshell-system get pvc
```

The controller egress policy is required: without it, the OCE chart's
default-deny egress blocks the API and worker from the gateway, and Namespace
provisioning never completes. Expect the SCC annotation `restricted-v2` and a
Bound claim.

The gateway runs in managed workspace mode: OpenShell creates and owns the
workspace namespaces, and their PVCs live there. `server.workspaceStorageClass`
selects their StorageClass, pinned to `gp3-csi` in the values; an empty value
would silently take the cluster default. Managed supervisors have unrestricted
egress by OpenShell's own policy.

The plaintext gateway is for an isolated single-tenant cluster. Its
NetworkPolicy matches namespace and pod labels, which are not an authentication
boundary. Use the `manifests/openshift/openshell-mtls` overlay and the
`scripts/openshell-mtls-post-render` post-renderer on any cluster with users
beyond the OCE control plane.

### 3. Resolve the OCE images

Deploy the published images. The resolver checks the controller's OCE commit is
on `origin/main` and that the runtime's OpenClaw pin matches that commit.

```bash
deploy/rhoai/scripts/resolve-images
source "$OCC_INPUT_DIRECTORY/images.env"
```

The resolver writes `images.env` and `published-images.json`. If the checkout
has moved past the image's OCE commit, confirm the chart and CLI are unchanged
before continuing:

```bash
export OCC_REV="$(jq -er .oceCommit "$OCC_INPUT_DIRECTORY/published-images.json")"
git -C "$OCE_CHECKOUT" diff --stat "$OCC_REV"..HEAD -- \
  deploy/helm apps/controller/src cmd/occ
```

A non-empty diff means the chart or CLI differs from the image build. Deploy
from a clean checkout at `OCC_REV` and carry these deployment assets into it.

### 4. Install PostgreSQL and prepare inputs

Install the PostgreSQL Operator and cluster, then wait for the primary Pod:

```bash
oc apply -f deploy/rhoai/manifests/openshift/base/operators/postgres-operator.yaml
oc -n openclaw-postgres wait \
  --for=jsonpath='{.status.installedCSV}'=postgresoperator.v5.8.9 \
  subscription/crunchy-postgres-operator --timeout=5m
oc -n openclaw-postgres wait \
  --for=jsonpath='{.status.phase}'=Succeeded \
  csv/postgresoperator.v5.8.9 --timeout=5m
oc wait --for=condition=Established \
  crd/postgresclusters.postgres-operator.crunchydata.com --timeout=5m
oc apply -f deploy/rhoai/manifests/openshift/base/database/postgres-cluster.yaml
until oc -n openclaw-postgres get pod \
  -l postgres-operator.crunchydata.com/cluster=oce-postgres,postgres-operator.crunchydata.com/role=master \
  -o name | grep -q .; do sleep 3; done
oc -n openclaw-postgres wait --for=condition=Ready pod \
  -l postgres-operator.crunchydata.com/cluster=oce-postgres,postgres-operator.crunchydata.com/role=master \
  --timeout=8m
```

Run the bootstrap SQL once for a fresh database, then write the private
connection files with full TLS verification. Never put these passwords in Helm
values or the Installation.

```bash
openssl rand -hex 24 > "$OCC_INPUT_DIRECTORY/occ-migrator-password"
openssl rand -hex 24 > "$OCC_INPUT_DIRECTORY/occ-application-password"
openssl rand -hex 32 > "$OCC_INPUT_DIRECTORY/occ-auth-secret"
export POSTGRES_POD="$(oc -n openclaw-postgres get pods \
  -l postgres-operator.crunchydata.com/cluster=oce-postgres,postgres-operator.crunchydata.com/role=master \
  -o jsonpath='{.items[0].metadata.name}')"
(
  printf "\\set migrator_password '%s'\n" "$(cat "$OCC_INPUT_DIRECTORY/occ-migrator-password")"
  printf "\\set application_password '%s'\n" "$(cat "$OCC_INPUT_DIRECTORY/occ-application-password")"
  cat deploy/rhoai/manifests/openshift/postgres-bootstrap.sql
) | oc -n openclaw-postgres exec -i "$POSTGRES_POD" -c database -- \
  psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 -f -
oc -n openclaw-postgres get secret oce-postgres-cluster-cert \
  -o jsonpath='{.data.ca\.crt}' | base64 --decode > "$OCC_INPUT_DIRECTORY/occ-database-ca.pem"
python3 - "$OCC_INPUT_DIRECTORY" <<'PY'
from pathlib import Path
from urllib.parse import quote
import sys

root = Path(sys.argv[1])
for role, password_file, output_file in (
    ('occ_migrator', 'occ-migrator-password', 'occ-migration-url'),
    ('occ_app', 'occ-application-password', 'occ-application-url'),
):
    password = quote((root / password_file).read_text().strip(), safe='')
    authority = role + ':' + password + '@oce-postgres-primary.openclaw-postgres.svc:5432'
    url = 'postgresql://' + authority + '/openclaw_enterprise?sslmode=verify-full&sslrootcert=/etc/openclaw/database-ca/ca.pem'
    (root / output_file).write_text(url)
PY
```

Prepare the OpenShift inputs and apply control-plane egress policies:

```bash
source "$OCC_INPUT_DIRECTORY/images.env"
export OCC_ADMIN_EMAIL='occ-admin@example.test'
deploy/rhoai/scripts/prepare-inputs
oc apply -f "$OCC_INPUT_DIRECTORY/control-plane-postgres-egress.yaml"
oc apply -f "$OCC_INPUT_DIRECTORY/control-plane-kube-api-egress.yaml"
```

Review the generated `values.yaml` and `installation.yaml`; they assume
`gp3-csi`, the `oce-role` labels, and the default OpenShift DNS and ingress
selectors.

Optional: to use Slack channels, install the Envoy Gateway controller before
installing OCC (the pinned commands in
[Enable private Agent routing](manifests/openshift/README.md#enable-private-agent-routing)),
then run `deploy/rhoai/scripts/prepare-channel-egress`. It verifies the Envoy
prerequisites and writes the matching `channelEgress` Helm and Installation
settings from the cluster's discovered Pod, Service, and node ranges. The chart
renders the channel Gateway and its egress fleet at install time, so these
inputs must be in place before the OCC install.

`agentNativeAdmin.domain` is `agents.` plus the Console host's parent domain,
for example `agents.$CLUSTER_APPS_DOMAIN`. The chart requires this suffix even
with the launcher disabled, because the Console session cookie is scoped to the
shared parent domain. A retained `values.yaml` keeps an existing value.

Generate the bootstrap administrator credentials once, then create the
bootstrap Secret before Helm. The chart reads `admin-password` and
`admin-service-key` from the Secret named by `bootstrap.credentials.secretName`
(`occ-bootstrap-credentials` from `prepare-inputs`). The service key is `occ_`
plus 32 random bytes in unpadded base64url; the JSON file wraps that key for
the `occ` CLI.

```bash
python3 - "$OCC_INPUT_DIRECTORY" <<'PY'
import json
import secrets
import sys
from pathlib import Path

root = Path(sys.argv[1])
key = 'occ_' + secrets.token_urlsafe(32)
for name, value in (
    ('initial-admin-password', secrets.token_hex(24)),
    ('initial-admin-service-key', key),
    ('initial-admin-service-key.json', json.dumps({'data': {'key': key}})),
):
    with (root / name).open('x') as output:
        output.write(value)
PY
yq -e '.bootstrap.credentials.secretName == "occ-bootstrap-credentials"' \
  "$OCC_INPUT_DIRECTORY/values.yaml"
oc -n openclaw-system create secret generic occ-bootstrap-credentials \
  --from-file=admin-password="$OCC_INPUT_DIRECTORY/initial-admin-password" \
  --from-file=admin-service-key="$OCC_INPUT_DIRECTORY/initial-admin-service-key"
```

The script refuses to overwrite existing files. Bootstrap registers these
credentials only on a fresh install and never returns them, so keep the files.
`occ installation install` can generate the files and create the Secret
instead; see
[production installation](../../docs/guides/deploy/production-installation.md#choose-bootstrap-credential-preparation).

Merge the Installation fragment, the provider harness address, and the runtime
class into the Installation:

```bash
export OPEN_SHELL_FRAGMENT=deploy/rhoai/manifests/openshift/openshell-installation-fragment.yaml
yq -i '. *= load(strenv(OPEN_SHELL_FRAGMENT))' "$OCC_INPUT_DIRECTORY/installation.yaml"
export OPENSHELL_SERVICE_IP="$(oc -n openshell-system get service openshell-gateway \
  -o jsonpath='{.spec.clusterIP}')"
yq -i '.drivers.compute.configuration.network.providerHarness.address = strenv(OPENSHELL_SERVICE_IP)' \
  "$OCC_INPUT_DIRECTORY/installation.yaml"
deploy/rhoai/scripts/validate-installation "$OCC_INPUT_DIRECTORY/installation.yaml"
oc apply -f deploy/rhoai/manifests/openshift/base/openshell/openshell-runtimeclass.yaml
```

The service integration is a prototype pending RFC review and cluster
qualification.

OCC is the Installation's TokenService
(`drivers.token_service: {id: occ, configuration: {}}`) and pushes provider
profiles through the gateway. The `source-control` rule's `gh` and git helper
binaries are plain network-policy entries and receive no credential. Remove
the whole rule if you select OpenShell Git transport (`repository.openShell`):
that selection refuses any `networkPolicies` endpoint on `github.com` or its
subdomains at startup
([protected OpenShell Git](../../docs/reference/repository-credentials/protected-openshell-git.md)).

Create the four system Secrets once, then install OCC:

```bash
oc -n openclaw-system create secret generic occ-installation-startup \
  --from-file=installation.yaml="$OCC_INPUT_DIRECTORY/installation.yaml"
oc -n openclaw-system create secret generic occ-database \
  --from-file=application-url="$OCC_INPUT_DIRECTORY/occ-application-url" \
  --from-file=migration-url="$OCC_INPUT_DIRECTORY/occ-migration-url"
oc -n openclaw-system create secret generic occ-database-ca \
  --from-file=ca.pem="$OCC_INPUT_DIRECTORY/occ-database-ca.pem"
oc -n openclaw-system create secret generic occ-auth \
  --from-file=secret="$OCC_INPUT_DIRECTORY/occ-auth-secret"

yq -i '.worker.maxAttempts = 30 | .worker.leaseDurationMs = 30000' \
  "$OCC_INPUT_DIRECTORY/values.yaml"
helm template oce "$OCE_CHECKOUT/deploy/helm/openclaw-enterprise" \
  --namespace openclaw-system -f "$OCC_INPUT_DIRECTORY/values.yaml" \
  > "$OCC_INPUT_DIRECTORY/oce-rendered.yaml"
oc apply --dry-run=server -f "$OCC_INPUT_DIRECTORY/oce-rendered.yaml"
helm upgrade --install oce "$OCE_CHECKOUT/deploy/helm/openclaw-enterprise" \
  --namespace openclaw-system -f "$OCC_INPUT_DIRECTORY/values.yaml" \
  --wait --timeout 7m
```

Do not scope the dry run with `-n openclaw-system`: the chart renders its own
`oce-installation-secrets-*` Namespace, and a fixed namespace makes `oc apply`
reject those objects.

After the API Service and Pod are ready, apply and verify the Console Route:

```bash
oc apply -f "$OCC_INPUT_DIRECTORY/console-route.yaml"
curl --fail --silent --show-error "https://$OCC_CONSOLE_HOST/healthz" >/dev/null
curl --fail --silent --show-error "https://$OCC_CONSOLE_HOST/console/login" >/dev/null
```

### 5. Grant tenant access

Bootstrap queues Namespace provisioning immediately. Find the assigned
Namespace and apply the exact worker and API grants without waiting; a Namespace
that has not converged within 15 minutes is marked `failed`.

```bash
export OCC_NAMESPACE="$(oc get namespaces -l openclaw.dev/namespace -o json |
  jq -er '.items | if length == 1 then .[0].metadata.labels["openclaw.dev/namespace"]
    else error("Select the intended Namespace explicitly") end')"
deploy/rhoai/scripts/grant-tenant-access
```

### 6. Build the CLI and sign in

The bootstrap credentials are already in `$OCC_INPUT_DIRECTORY` from step 4.
Point the CLI at the client key file:

```bash
export OCC_URL="https://$OCC_CONSOLE_HOST"
export OCC_SERVICE_KEY_FILE="$OCC_INPUT_DIRECTORY/initial-admin-service-key.json"
deploy/rhoai/scripts/build-occ
deploy/rhoai/bin/occ installation get
deploy/rhoai/bin/occ namespace list
```

The default Namespace must report `ready`. Sign in to
`https://$OCC_CONSOLE_HOST/console/login` with `OCC_ADMIN_EMAIL` and the
password in `$OCC_INPUT_DIRECTORY/initial-admin-password`.

### 7. Deploy the first Agent and the Control UI

Enable private Envoy routing before creating an Agent. Follow
[Enable private Agent routing](manifests/openshift/README.md#enable-private-agent-routing).

Deploy one dedicated Codex Agent as described in
[manifests/agents/README.md](manifests/agents/README.md). It selects the tenant,
attaches it to the Gateway, enrolls the model Source, creates the Configuration
and Agent, saves its model network policy, admits the Gateway SCC, and verifies
the deployment.

After the Agent reports `succeeded`, add its authenticated Control UI Route:
[Control UI Route](manifests/openshift/README.md#control-ui-route). Apply the
OAuth proxy, grant access to the intended OpenShift user, add the Route origin
to the Configuration, redeploy the Agent, and complete a real model turn.

## Optional: OpenShell dashboard and Keycloak

The dashboard adds a separate Keycloak login for inspecting the OpenShell
gateway; OCC and Agent sign-in stay unchanged. Follow
[manifests/dashboard/README.md](manifests/dashboard/README.md) after OCC,
OpenShell, and PostgreSQL work.

## Optional: team-claw Keycloak login

Run one Codex Agent with individual human profiles and a shared workspace. The
helpers create local Keycloak accounts, an OIDC client, a membership group, and
an OAuth2 Proxy Deployment in the Agent's gateway Namespace. They require an
OCE release with explicit human Gateway identities; verify the release first.

Set the Agent identifiers and private paths:

```bash
export OCC_NAMESPACE='<OCC Namespace ID>'
export AGENT_ID='<Agent ID>'
export CONFIGURATION_ID='<Configuration ID>'
export GATEWAY_NAMESPACE='<tenant Kubernetes namespace>'
export GATEWAY_SERVICE='<gateway Service name>'
export KEYCLOAK_URL='https://<keycloak-host>'
export KEYCLOAK_REALM='team-claw'
# REQUIRED for an existing realm; use values that do not exist there yet.
export KEYCLOAK_CLIENT_ID='team-claw-browser'
export KEYCLOAK_GROUP_NAME='team-claw-members'
export TEAM_CLAW_HOST='<new login hostname>'
export TEAM_LOGIN_DIRECTORY="$HOME/.local/state/openclaw-enterprise/team-login"
install -d -m 700 "$TEAM_LOGIN_DIRECTORY"
printf '%s\n' '["alice", "bob"]' > "$TEAM_LOGIN_DIRECTORY/users.json"
printf '%s\n' '["alice"]' > "$TEAM_LOGIN_DIRECTORY/administrators.json"
export TEAM_USERS_FILE="$TEAM_LOGIN_DIRECTORY/users.json"
export TEAM_ADMIN_USERS_FILE="$TEAM_LOGIN_DIRECTORY/administrators.json"
```

Create a new realm with `deploy/rhoai/scripts/create-team-login-realm`. To reuse
an existing realm, run `deploy/rhoai/scripts/prepare-team-login-users`, point
`TEAM_USERS_FILE` at the generated `normalized-users.json`, use those names in
`TEAM_ADMIN_USERS_FILE`, then run `deploy/rhoai/scripts/add-agent-keycloak-client`;
this normalizes usernames before the client validates administrator membership.
Each new account gets a temporary password in `initial-passwords.json`; give it
to its owner and delete the file.

Then prepare and deploy the proxy:

```bash
deploy/rhoai/bin/occ configuration get "$CONFIGURATION_ID" -o json \
  > "$TEAM_LOGIN_DIRECTORY/current-configuration.json"
export CONFIGURATION_FILE="$TEAM_LOGIN_DIRECTORY/current-configuration.json"
deploy/rhoai/scripts/prepare-team-login
deploy/rhoai/scripts/configure-team-login-scopes
oc apply --dry-run=server -f "$TEAM_LOGIN_DIRECTORY/proxy-manifests-private.json"
oc apply -f "$TEAM_LOGIN_DIRECTORY/proxy-manifests-private.json"
```

Deploy the updated Configuration without `gateway.roles`, require deployment
status `succeeded`, then verify two different human logins. Remove the Agent's
previous shared-admin OAuth proxy only after the new proxy works; it bypasses
the per-person identity grants.

## Other profiles

- **OCC admin launcher**: keep `agentNativeAdmin` disabled during bootstrap; after
  private routing is ready, follow
  [OCC admin launcher](manifests/agents/native-admin.md) to enable it in the
  Helm values and publish each Agent's admin endpoint.
- **OpenShell mTLS**: follow
  [openshell-mtls](manifests/openshift/openshell-mtls/README.md) to require
  client certificates, mount OCE's certificate, and keep the post-renderer on
  later gateway upgrades.
- **Slack**: channel traffic leaves only through the managed Envoy egress
  fleet; the retired chart-managed Slack proxy and its `runtime.channels`
  proxy settings are gone. Install the Envoy Gateway controller before the OCC
  chart, run `scripts/prepare-channel-egress` to write the `channelEgress`
  Helm and Installation inputs, and install OCC with them. Configure the
  Agent's `channels.slack` native settings with Secret-backed tokens as the
  [channel egress guide](../../docs/guides/deploy/channel-egress.md) documents. After the control plane is ready,
  grant the fleet's Envoy ServiceAccount the nonroot SCC:

  ```bash
  CHANNEL_FLEET_DEPLOYMENT="$(oc -n envoy-gateway-system get deployments \
    -l gateway.envoyproxy.io/owning-gateway-namespace=openclaw-system,gateway.envoyproxy.io/owning-gateway-name=openclaw-channel-egress \
    -o name)"
  CHANNEL_FLEET_SA="$(oc -n envoy-gateway-system get "$CHANNEL_FLEET_DEPLOYMENT" \
    -o jsonpath='{.spec.template.spec.serviceAccountName}')"
  oc -n envoy-gateway-system create rolebinding eg-channel-egress-nonroot \
    --role=eg-nonroot-v2 --serviceaccount="envoy-gateway-system:$CHANNEL_FLEET_SA"
  ```

  The `eg-nonroot-v2` Role comes from the routing stage's
  `envoy-controller-scc-rbac.yaml`. Channel-enabled Agents need the managed
  workspace mode this profile installs; the retired operator workspace mode
  failed channel egress preparation.
- **Widgets**: `scripts/prepare-widget-preview` prepares the preview inputs;
  apply `manifests/widgets/` for the public Route and its certificate. The Route
  reaches the Envoy sandbox listener, so Compute's method and header filters
  apply.

## Upgrade

Use `occ installation upgrade` from the reviewed release checkout; do not
reapply bootstrap. Follow [Upgrade the OCE deployment](UPGRADE.md) to
resolve the published images, check out their source revision, render the
owner-only profile with `deploy/rhoai/scripts/prepare-upgrade-profile`, then
run `plan`, `migration check`, and `apply`. The CLI ships in current
published releases.

## Verification

```bash
python3 -m unittest discover -s deploy/rhoai/tests -v
oc kustomize deploy/rhoai/manifests/openshift/base
oc kustomize deploy/rhoai/manifests/openshift/overlays/test
oc kustomize deploy/rhoai/manifests/openshift/openshell-git
oc kustomize deploy/rhoai/manifests/openshift/openshell-mtls
oc kustomize deploy/rhoai/manifests/widgets
```

The advisory `Check RHOAI deployment assets` workflow runs these checks when
this directory changes. Rendering the pinned gateway chart offline with
`helm template` additionally needs `--api-versions agents.x-k8s.io/v1beta1`,
or the chart's agent-sandbox preflight fails on the missing CRD.

## Limits

- Example hostnames, IP addresses, and `${VARIABLE}` placeholders need private
  overrides; keep credentials, kubeconfigs, and rendered overlays outside the
  repository.
- The PostgreSQL example runs one instance without backups or replicas; the
  dashboard's Keycloak database inherits those limits.
- The `occ-bootstrap-credentials` Secret and its source files grant both
  bootstrap administrator identities. The chart reads the Secret only on
  installation; editing it does not rotate credentials.
- The storage class, node labels, DNS selectors, and router selectors assume
  the profile above; adjust the private inputs for another cluster.
- `prepare-inputs` records the router Pod addresses and the PostgreSQL primary
  address as snapshots. Run it once during bootstrap. After a node change,
  router restart, or database failover, run `prepare-inputs refresh` to update
  the discovered addresses and egress inputs without resetting routing,
  approved API clients, the trusted-proxy preset, or admin-launcher settings;
  it also fills an empty `agentNativeAdmin.domain`. Then apply the updated values,
  `$OCC_INPUT_DIRECTORY/control-plane-kube-api-egress.yaml`, and the
  Installation Secret. A stale router snapshot surfaces as API 403 responses
  with `Production admission requires a direct request or forwarded headers
  from a configured trusted proxy`; run the refresh and reapply the values.
- The widget preview certificate is a wildcard for the whole apps domain; trust
  its private CA only on clients that use previews.
- The cert-manager and PostgreSQL operator subscriptions approve channel
  upgrades automatically; pin them with `installPlanApproval: Manual` and
  approve only the selected CSV, as the Keycloak procedure does, if unattended
  changes are not acceptable.
