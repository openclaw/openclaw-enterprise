# Managed OpenShell tests

The local tests exercise the real Sandbox Driver with fixture transports and
run the image bootstrap on a filesystem. They cover `service` selection, the
`legacy` default, storage ownership, workload rendering, protobuf messages and
the required Envoy route.

```sh
node --test \
  tests/conformance/openshell-managed-bootstrap.test.ts \
  tests/conformance/openshell-gateway-wire.test.ts \
  tests/conformance/kubernetes-provider-harness.test.mjs \
  tests/conformance/kubernetes-harness-workspace-volume.test.ts \
  tests/conformance/kubernetes-compute.test.mjs \
  tests/integration/sandbox-driver-startup.test.ts
```

On a disposable cluster, verify both Harnesses with OCE denied access to the
managed namespace. Check node enrollment and reconnection through Envoy and
removal of obsolete direct ingress policies. Deploy an Agent, write a workspace
file, complete a model or tool turn, then replace and restart the workload.
Check that Sandbox and PVC identities stay stable and the file persists.
Confirm that final Agent deletion removes the Sandbox and PVC. Exercise rejected
peers, failed bootstrap, unsupported updates and lost acknowledgments.
See [stop and replacement ordering](../flows/openshell-managed-workload.md#stop-and-replacement-ordering).

The Provider and [Git replacement](openshell-git-replacement.md) scenarios
exercise parts of that workflow.

## Template resource delivery

Select `openshell-template-resources` to check actual Agent container sizing in
both integration modes. The input labels `operator` and `managed` select
`integrationMode: legacy` and `integrationMode: service`, respectively.
Prepare two disposable loopback k3d installations with
enforcing NetworkPolicies, this branch's API and worker, compatible OpenShell
APIs, and digest-pinned Codex and Gateway images. Use an existing authorized model
Credential Source. Give the observer permission to list Pods and get
`sandboxes.agents.x-k8s.io` in the Harness namespace, and to list Pods and
exec into the Gateway Pod in the tenant namespace.

Create one private input file per installation. Use the
[Provider replacement example](#provider-replacement) for the shared connection
fields. The template fixture takes only `modelSourceId` and still expects the
legacy Source type `openai` or `codex-pat`. The managed static Sources used in
the replacement test do not satisfy that check.

In each file set `kubeconfigPath` (absolute path), `kubernetesContext` (the
corresponding `k3d-*` context) and `harnessNamespace` (where OpenShell runs
the Agent Pod). The test reads the Sandbox name from the Pod’s controlling
Sandbox and verifies its ID against the gateway. Each file also needs
`expectedResources`, the independently selected Kubernetes container requests and
limits. Include the ephemeral-storage request `256Mi` and limit `1Gi`; use the
quantity spelling returned by Kubernetes. The operator file also needs
`expectedMounts`, a nonempty array of approved volume-mount objects such as
`{ "mountPath": "/sandbox/enterprise", "subPath": "workspace" }`.

Disable OpenShell's `allow_driver_config` permission for the managed installation.
The test first deploys through OCE, then sends a negative-control create request
with caller driver config. That request must fail specifically because caller
driver config is disabled. Cleanup deletes the probe if the server unexpectedly
accepts it. Keep this installation disposable.

Set `OCC_TEST_OPENSHELL_RESOURCES_INPUT_FILE` to a private JSON file that maps
`operator` and `managed` to the absolute paths of those two input files:

```sh
OCC_TEST_QA_MATRIX=1 OCC_TEST_QA_INSTALLATION=kubernetes \
  OCC_TEST_QA_PRESET=Codex OCC_TEST_QA_SCENARIOS=openshell-template-resources \
  OCC_TEST_OPENSHELL_RESOURCES_INPUT_FILE=/tmp/oce-test/resources.json \
  node --test tests/integration/qa-matrix-real.test.mjs
```

If the host can run only one cluster at a time, keep both paths in the input
map. Run the command twice. Add `--test-skip-pattern='operator template sizing'`
after `--test` while the managed cluster runs. Use
`--test-skip-pattern='managed template sizing'` while the operator cluster runs.
Each filtered report covers the named stage that ran. Check that both stages
passed at the same commit.

The scenario deploys an
Agent through the API, compares its real Pod resources, verifies operator mounts,
reads and writes a workspace file, and completes a real model turn. Cleanup removes
the run-owned Agent, role and grant. Each Agent uses the prepared source directly.

Focused lifecycle tests additionally check missing or changed resource readback,
protobuf round trips, and refusal of managed sizing changes before update/start.
Those controlled responses are not cluster proof of failed replacement.
This scenario is registered in the QA lane but is not in hosted advisory jobs;
those jobs do not prepare compatible managed installations.

## Provider replacement

This test stops one Agent between deployments and checks that it keeps its
Sandbox while a peer stays on the original model Provider.

Use a disposable loopback k3d installation with this branch's API and worker,
Kubernetes Compute, one worker and a [managed OpenShell Sandbox](../reference/drivers/kubernetes-openshell-compute.md)
in service mode with persistent storage. Use TokenService with the native
credential delivery supplied by the Sandbox. Omit the legacy
`drivers.credential_proxy` selection. Select the kubeconfig and context
explicitly. Prepare a ready Namespace and a dedicated Codex Configuration.

Have the setup owner [enroll two managed static model Sources](../reference/credential-sources/managed-static.md#register-a-source)
in that Namespace with the same authorized credential and preset (`openai` or
`codex-pat`). Both must be ready and have distinct IDs. The test reads the IDs
and preset metadata. It cannot verify that the underlying credentials match.
Do not copy a stored secret or clone a Source response.

The private service key must be able to read the Namespace, Configuration and
both Sources, operate both Sources, manage the two test Agents and their network
policies, enable policy editing, and create and remove the test role and bindings. The changing Agent
gets `operate` on A and B. The peer gets it only on A. See the
[permission conditions](../reference/cheatsheets/permissions.md).

Use a test account that already permits `:danger-full-access` inside OpenShell.
The Kubernetes client lists and execs into Gateway Pods in the mapped namespace.
The OpenShell client reads Sandboxes, Providers and policy status and runs the
curl probe inside the Sandbox. Check those permissions before starting.

Choose a model and allow the [requests for its preset](../reference/credential-sources/managed-static.md#native-model-requests)
for exactly one [stock Codex executable](../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts)
in the API and worker's `sandboxNetworkPolicyCeiling`. For `openai`, use the
OpenAI Responses endpoint without standalone web search. For `codex-pat`, use
the preset's account and model routes without a custom provider override.

The following x64 OpenAI example includes the [delegated probe](../reference/sandbox-policies.md).
The runtime needs `/usr/bin/curl`. Start with no saved Agent additions and no
default curl route to `example.org:443`. The host must be reachable when granted.

```yaml
sandboxNetworkPolicyCeiling:
  - id: managed-model
    binary: /app/node_modules/openclaw/node_modules/.pnpm/@openai+codex@0.164.0-linux-x64/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/bin/codex
    host: api.openai.com
    ports:
      - from: 443
        to: 443
  - id: managed-revision-probe
    binary: /usr/bin/curl
    host: example.org
    ports:
      - from: 443
        to: 443
```

Reload the API and worker after changing startup configuration. Select the
matching Gateway and store the raw service key in a private regular file.

Set `OCC_TEST_OPENSHELL_REPLACEMENT_INPUT_FILE` to a private JSON file:

```json
{
  "disposable": true,
  "apiUrl": "http://127.0.0.1:4000",
  "serviceKeyFile": "/tmp/oce-test/service-key.txt",
  "namespaceId": "ns_REPLACE",
  "gatewayNamespace": "REPLACE_TENANT_KUBERNETES_NAMESPACE",
  "configurationId": "cfg_REPLACE",
  "modelSourceId": "cs_REPLACE_A",
  "additionalModelSourceId": "cs_REPLACE_B",
  "model": "REPLACE_AUTHORIZED_MODEL",
  "gatewayClient": {
    "endpoint": "https://127.0.0.1:8080",
    "rootCertificatePath": "/tmp/oce-test/ca.crt",
    "auth": {
      "mode": "mtls",
      "certificatePath": "/tmp/oce-test/tls.crt",
      "privateKeyPath": "/tmp/oce-test/tls.key"
    }
  }
}
```

```sh
export OCC_TEST_KUBERNETES_KUBECONFIG=/tmp/oce-test/kubeconfig
export OCC_TEST_KUBERNETES_CONTEXT=k3d-oce-test
export OCC_TEST_OPENSHELL_REPLACEMENT_INPUT_FILE=/tmp/oce-test/replacement.json
node --test tests/integration/openshell-provider-replacement-real.test.ts
```

Before switching from A to B, the test stops the changing Agent at its expected
revision and waits for Stop to complete. It checks the Sandbox ID and the shared
Provider ID before Stop, while stopped and after redeployment. The peer stays
attached to A on its original revision and answers a fresh model turn while the
other Agent is stopped. The test also redeploys unchanged, updates the Source
and network grant separately and together, and checks that curl succeeds only
while granted.

Cleanup uses confirmed IDs to remove the test's Agents, bindings and role. It keeps
both prepared Sources. If a role or Agent was created but the helper received no
usable ID, that resource can remain. The helper reports the collection and the
SHA-256 of the requested name. It does not repeat the POST.

To find a candidate in the selected Namespace, hash its exact UTF-8 name without
a trailing newline. A matching hash alone does not prove ownership. Confirm what
the original request created before deleting anything or running the test again.

Missing input skips the standalone test. A selected QA run requires it
with `OCC_TEST_QA_SCENARIOS=openshell-provider-replacement` and the Kubernetes
Codex preset. The Git replacement and template resource cases use their own
inputs.

For an operator-approved existing cluster, use the
[historical explicit cluster selection](https://github.com/openclaw/openclaw-enterprise/blob/a0d583bb7bdb4c2dd5ae43897926c037acfbf0be/docs/testing/openshell-git-replacement.md#existing-cluster-selection).
