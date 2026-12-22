# Install repository access for Kubernetes Agents

Enable the optional repository credential service alongside the single OCC
worker. Complete the [production installation prerequisites](../deploy/production-installation.md)
and use its operator shell, `KUBECONFIG_FILE`, `CONTEXT`, `OCC_INPUT_DIRECTORY`
and `openclaw-system` namespace. Run these commands from the repository root.
Use Kubernetes Compute-owned dedicated Codex with compatible
[Harness authentication](../../reference/agents.md#harness-authentication) and no
Sandbox Driver.

Before replacing an old signing gateway, stop admissions and let accepted work drain
on that owner. Preserve unresolved cleanup there. Do not transfer keys, widen
approvals, or replay uncertain issuance or PR creation. With no outstanding work,
configure the prepared path directly.

## Prepare the registry and protected inputs

Create `registry.json` using the [canonical registry schema](../../reference/repository-credentials.md#canonical-platform-registry).
Use the real GitHub App, installation and numeric repository IDs, and the
server-assigned OCC Namespace IDs. One GitHub App installation can serve several
repositories. Each Agent binding gets a session for one repository. See
[Gitea policy](../../reference/repository-credentials/gitea.md) for its separate
configuration. The example below uses Backend ID `repository-backend`, registry
maximum duration `86400`, `git-write`, and one exact branch ref.

Choose the Namespace first with `occ namespace list` on an existing installation.
For a fresh installation, initially leave this optional capability disabled,
bootstrap OCC, then obtain its Namespace IDs before enabling it. Repository
names or Kubernetes namespace names do not substitute for those IDs.

Place these operator inputs in a private directory such as `/secure/occ/repositories`:

| File                 | Required contents                                                |
| -------------------- | ---------------------------------------------------------------- |
| `registry.json`      | Nonsecret canonical registry with exact Namespace/profile policy |
| `config.json`        | Service configuration below                                      |
| `private-key.pem`    | Worker-only RSA key for the registry's GitHub App                |
| `custody.key`        | Worker-only random 32-byte custody key                           |
| `tls.crt`, `tls.key` | Gateway certificate chain and matching private key               |
| `ca.crt`             | Public PEM CA trust for that certificate, without private keys   |

Leave `tls.crt`, `tls.key`, and `ca.crt` absent until Helm renders the broker
origin in the next section. The certificate's exact DNS SAN must cover the
rendered internal Service hostname. Wildcard or Common Name fallback does not
satisfy the Kubernetes projection check. The internal Service exposes HTTPS 443
and forwards to sidecar port 8443. Do not disable certificate verification or
use the TLS private-key Secret as the public trust input.

Write `config.json` with the same Backend ID and duration policy as the registry:

```json
{
  "gateway": {
    "listen": "0.0.0.0:8443",
    "controlSocket": "/run/openclaw/repository-control/private/control.sock"
  },
  "sessionPolicy": {
    "maximumDurationSeconds": 86400,
    "defaultProfile": "git-write",
    "allowedProfiles": ["git-write"]
  },
  "backend": {
    "kind": "github-prepared-git-registry",
    "backendId": "repository-backend"
  }
}
```

This is the Kubernetes projection input. The sidecar supplies the broker origin
from Helm's repository credential hostname helper, then supplies protected
registry and TLS file paths after copying its selected projection into
private owned files. It rejects an explicit `gateway.publicOrigin` that differs
from the Helm-derived origin and rejects a serving certificate that does not
cover that host. For direct standalone startup, use the
[standalone configuration](../../reference/repository-credentials.md#standalone-service-inputs)
with explicit file paths instead.

Plan session capacity before enabling many Agents. The single sidecar holds
every repository session in the installation: one per binding of each deployed
version. A closing session keeps its slot until disposal, so stopped or
replaced versions can hold slots for a while. The default limit is 16
sessions, and one Agent may have up to 16 bindings. When the limit is reached, new sessions
fail with a retryable `overloaded` error until slots free. To raise it, add
`"limits": { "sessions": 64 }` (any positive integer) to `config.json`. Other
[service bounds](../../reference/repository-credentials.md#client-routing-and-limits),
such as 32 concurrent exchanges, stay unchanged; raise them only with measured
load.

Run these commands one at a time. Kubernetes rejects a request to create a
ConfigMap or Secret that already exists. If a command fails, stop. Before
continuing, verify that each existing input matches the intended values and
that the registry ConfigMap, if present, is immutable. Create only the missing
inputs.

Keep key contents out of Installation YAML, Helm values, Agent configuration
and command arguments.

```bash
chmod 700 /secure/occ/repositories
chmod 600 /secure/occ/repositories/config.json \
  /secure/occ/repositories/private-key.pem
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n openclaw-system \
  create configmap occ-repository-registry-v1 \
  --from-file=registry.json=/secure/occ/repositories/registry.json \
  --dry-run=client -o json | \
  python3 -c 'import json,sys; value=json.load(sys.stdin); value["immutable"]=True; json.dump(value,sys.stdout)' | \
  kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n openclaw-system create -f -
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n openclaw-system \
  create secret generic occ-repository-service \
  --from-file=config.json=/secure/occ/repositories/config.json
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n openclaw-system \
  create secret generic occ-repository-app \
  --from-file=private-key.pem=/secure/occ/repositories/private-key.pem
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n openclaw-system \
  create secret generic occ-repository-custody \
  --from-file=custody.key=/secure/occ/repositories/custody.key
```

## Select composition and network access

Add the [GitHub Backend and Driver fragment](../../reference/backends.md#github-repository-credentials)
to the existing Installation YAML. Set its Backend ID to `repository-backend`
and `sessionDurationSeconds` to `86400`. Select the optional capability through
`repository.nativeSender` and `repository.preparedGitHub`, with the matching
Backend `drivers.repo` policy member. The worker alone mounts the App key and
32-byte custody key. Keep the registry, control socket, and public CA paths shown
in the fragment so they match the Helm mounts.

For native delivery only, add this peer under the existing
`drivers.compute.configuration.network` object, retaining its other settings.
Startup refuses it without `repository.nativeSender`:

```yaml
repositoryCredentials:
  namespace: openclaw-system
  podLabels:
    app.kubernetes.io/name: openclaw-enterprise
    app.kubernetes.io/instance: oce
    app.kubernetes.io/component: worker
  port: 8443
```

The broker origin comes from admitted repository session material; fresh Helm
installs mint sessions for `git.<release-namespace>.svc.<clusterDomain>`, using
the configured repository credential cluster domain. Use the runtime image with
the OpenClaw bridge that forwards stock Codex network settings. No custom Codex
binary or Installation capability declaration is required. Compute derives the
bound Agent's broker hostname and policy from admitted session material.

Use the actual Helm release name for `app.kubernetes.io/instance`. Grant the
chart's tenant-worker RoleBinding in each tenant namespace as described in the
[Agent preparation guide](../deploy/production-agents.md#grant-tenant-rolebindings).
With the feature enabled, that role includes the material Secret operations
needed by Compute. The Agent never mounts the control socket or App key.

From the repository root, run `pnpm install --frozen-lockfile`. Then build the
service with `pnpm credentials:build` and `pnpm credentials:image`, then publish and select its immutable image reference. Also build the full
Agent runtime using the [repository-root Docker context](../repository-credentials.md#prepare-the-platform-installation).
Add the following to your existing Helm values, replacing the image placeholder
before rendering:

```yaml
repositoryCredentials:
  enabled: true
  authority: prepared-git
  preparedCustodySecretName: occ-repository-custody
  image: "<credential-service-image>@sha256:<digest>"
  serviceName: git
  hostname: "" # Empty selects git.<release-namespace>.svc.<clusterDomain>.
  backendId: repository-backend
  registryConfigMapName: occ-repository-registry-v1
  serviceConfigSecretName: occ-repository-service
  appKeySecretName: occ-repository-app
  tlsSecretName: occ-repository-tls
  publicCaSecretName: occ-repository-ca
```

`backendId` must follow the Backend ID rule: 1 to 200 characters, with no
leading or trailing whitespace and no control characters or line or paragraph
separators. It must also fit in 200 UTF-16 code units, because repository
bindings store a GitHub Backend ID under that bound: 100 emoji fit and 101 do
not. The chart refuses any other spelling, the same checks Installation
startup applies before it saves the GitHub Backend. Supply the same literal ID
in chart values, service configuration, and the registry. The chart handles
Kubernetes dollar escaping; do not pre-escape values such as `github-$$` or
`github-$(BACKEND)`. The origin helper reports the original logical ID.
The chart permits unrestricted Worker egress and grants ingress from tenant
embedded gateways and dedicated Agent Pods on port 8443. Compute grants
corresponding egress only to
the repository consumer; see the
[network selectors](../../reference/drivers/kubernetes-compute/networking-and-isolation.md#networking). Existing model/network
rules still apply. For repository-bound dedicated Codex, Compute allows the exact broker hostname and sets stock Codex `allow_local_binding = true` and
`mode = "full"`. This permits local binding, disables Codex's additional
private-address guard, and permits all HTTP methods at otherwise allowed
destinations. Explicit denies, TLS verification, and broker authorization remain
in effect. Unbound Agents receive no generated policy change. Because worker and
sidecar share a Pod network namespace, these rules do not isolate containers
within that Pod.

Use the release checkout's pinned Node.js version (24.22.1) to run the helper.
Use the broker hostname from the rendered worker sidecar argument as the
certificate's DNS SAN.

```bash
node scripts/render-repository-credentials-origin.ts \
  --release oce --namespace openclaw-system \
  --values "$OCC_INPUT_DIRECTORY/values.yaml" \
  > "$OCC_INPUT_DIRECTORY/repository-broker.json"
export REPOSITORY_BROKER_HOSTNAME="$(yq -p=json -r '.hostname' \
  "$OCC_INPUT_DIRECTORY/repository-broker.json")"
export REPOSITORY_BROKER_ORIGIN="$(yq -p=json -r '.origin' \
  "$OCC_INPUT_DIRECTORY/repository-broker.json")"
test "$REPOSITORY_BROKER_ORIGIN" = "https://$REPOSITORY_BROKER_HOSTNAME"
```

Provision the certificate through your issuer with
`$REPOSITORY_BROKER_HOSTNAME` as a DNS SAN, then save the resulting public chain,
private key, and public CA as `/secure/occ/repositories/tls.crt`,
`/secure/occ/repositories/tls.key`, and `/secure/occ/repositories/ca.crt`.
If you change namespace, Service name, or cluster domain, rerun the helper and
reissue the certificate before applying the chart.

Create the TLS and public-CA Secrets after the files exist:

```bash
chmod 600 /secure/occ/repositories/tls.key
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n openclaw-system \
  create secret tls occ-repository-tls \
  --cert=/secure/occ/repositories/tls.crt --key=/secure/occ/repositories/tls.key
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n openclaw-system \
  create secret generic occ-repository-ca \
  --from-file=ca.crt=/secure/occ/repositories/ca.crt
```

The [image upgrade helper](../deploy/production-upgrade.md) carries forward the
running broker's Service name and exact hostname automatically. For direct Helm
upgrades of an existing installation with active repository sessions, keep
`repositoryCredentials.serviceName` and `repositoryCredentials.hostname` set to
the current Service name and exact broker hostname. The hostname must be
`<serviceName>.<namespace>.svc` or that name followed by `.<clusterDomain>`;
URLs, ports, and unrelated hosts are rejected. For example, a broker using
`openclaw-enterprise-repository-credentials.openclaw-system.svc` must retain that
full value in `hostname`, even with the same Service name. Preserve its CA and
certificate until sessions drain. Then issue a certificate for
`git.<namespace>.svc.<clusterDomain>`, set `serviceName` to `git`, clear
`hostname` to use the derived name, and deploy new Agent revisions. Restarting the broker process can lose in-memory sessions, and
an old mounted session also pins the broker origin and public trust material it
received at admission. The chart cannot detect whether sessions have drained;
upgrades fail unless `serviceName` is explicit so operators choose the current
name or the deliberate cutover name.

## Install and verify

Compute the SHA-256 digest of the edited Installation YAML and save it in the
existing Helm values. This changes the API and worker Pod templates so both
deployments load the updated startup Secret. Then render the proposed upgrade:

```bash
OCC_INSTALLATION_CHECKSUM="$(python3 -c \
  'import hashlib, pathlib, sys; print(hashlib.sha256(pathlib.Path(sys.argv[1]).read_bytes()).hexdigest())' \
  "$OCC_INPUT_DIRECTORY/installation.yaml")" || exit 1
export OCC_INSTALLATION_CHECKSUM
yq -i '.controlPlane.installationChecksum = strenv(OCC_INSTALLATION_CHECKSUM)' \
  "$OCC_INPUT_DIRECTORY/values.yaml" || exit 1
helm template oce deploy/helm/openclaw-enterprise --is-upgrade --namespace openclaw-system \
  -f "$OCC_INPUT_DIRECTORY/values.yaml" > /tmp/oce-rendered.yaml
```

If rendering fails, stop and correct the values. Review the complete rendered
manifests before continuing. If the Installation YAML changes, regenerate the
checksum, render the upgrade, and review the manifests again. Upgrade mode
includes the installation check and requires an explicit repository credential
Service name.

After successful rendering and review, update the operator-owned startup Secret
from the edited Installation YAML and upgrade the existing release. The patch
replaces only the Installation key, preserves the Secret's
`openclaw.dev/installation-id` annotation, and does not print the file:

```bash
export OCC_INSTALLATION_SECRET="$(yq -er '.installation.secretName // "occ-installation-startup"' "$OCC_INPUT_DIRECTORY/values.yaml")"
export OCC_INSTALLATION_KEY="$(yq -er '.installation.key // "installation.yaml"' "$OCC_INPUT_DIRECTORY/values.yaml")"
jq -n --arg key "$OCC_INSTALLATION_KEY" --rawfile document "$OCC_INPUT_DIRECTORY/installation.yaml" \
  '{data: {($key): ($document | @base64)}}' |
  kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n openclaw-system \
    patch secret "$OCC_INSTALLATION_SECRET" --type merge --patch-file /dev/stdin
helm upgrade oce deploy/helm/openclaw-enterprise \
  --kubeconfig "$KUBECONFIG_FILE" --kube-context "$CONTEXT" \
  --namespace openclaw-system -f "$OCC_INPUT_DIRECTORY/values.yaml" \
  --wait --timeout 5m
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n openclaw-system \
  rollout status deployment/openclaw-enterprise-api
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" -n openclaw-system \
  rollout status deployment/openclaw-enterprise-worker
```

Expect one worker Pod, a `Recreate` deployment and the internal HTTPS Service.
Before deploying an Agent, check both `initContainers` and `containers` in
the rendered worker Pod template.

- Only the restartable `worker` init container mounts the GitHub App signing
  key, custody key and Kubernetes API service-account token.
- The `repository-credentials` container mounts the service configuration
  and TLS certificate and key. It shares the private control socket with
  `worker`.

The API and both worker Pod containers mount the registry. The API and
`worker` also mount the public CA.

A ready sidecar confirms protected startup and the control listener. Continue
with [Agent creation, deployment and a repository task](../repository-credentials.md#create-and-deploy-an-agent)
to verify the actual consumer. Registry or certificate mismatch fails closed;
check IDs, exact paths, DNS SAN and public trust first.

A worker Pod restart, such as a rollout, upgrade or node drain, stops the
credential service and its in-memory sessions. On a normal shutdown the service
records that each session is disposed. At its next maintenance pass, within
about 30 seconds, the worker opens a new session for each running version and
delivers new session files. This recreates each dedicated Codex Pod. Git access
resumes without a new deployment or a change in deployment status. The Agent's
[workspace volume](../../reference/drivers/kubernetes-compute/storage-and-credentials.md#harness-storage)
keeps `/home/node/workspace`, generated images and the Codex session files in
`/home/node/.codex/sessions`. Codex can show an empty thread history after Pod
replacement even when those files remain. Before retrying an interrupted push,
check whether the remote branch already contains your commit. Pod replacement
stops running processes and discards files outside persistent mounts, including
files in `/tmp`. Plan restarts for times when Agents are idle.

If the service stops without recording disposal, for example when its container
is killed, the worker cannot prove the old session ended and does not replace it.
Inspect retained cleanup obligations before explicitly deploying a new authorized
version. That deployment does not settle old cleanup or replay repository
operations. See [restart and cleanup limits](../../reference/repository-credentials.md#repo-driver-contract).
Updating policy requires a new immutable registry ConfigMap and consistent
selection by all three consumers; existing admitted grants are not silently widened.
