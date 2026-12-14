# Managed OpenShell tests

The local tests exercise the real Sandbox Driver with fixture transports and
run the image bootstrap on a filesystem. They cover managed selection, refusal
of the removed settings, storage ownership, workload rendering, protobuf messages
and the required Envoy route.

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

## Template resource delivery

Select `openshell-template-resources` to check container sizing and runtime
status for an OpenShell-managed Harness. The QA matrix runs only the `managed`
case. The [current Sandbox Driver](../reference/drivers/kubernetes-openshell-compute.md)
rejects `integrationMode` and cannot use operator-owned OpenShell storage.

Prepare one disposable loopback k3d installation with enforcing NetworkPolicies,
the API and Worker under test, compatible OpenShell
APIs, and digest-pinned Codex and Gateway images. Prepare a ready Namespace, a
Dedicated Codex Configuration and a ready TokenService Credential Source for
its model. Give the observer permission to list Pods and get
`sandboxes.agents.x-k8s.io` in the Harness namespace, and to list Pods and
exec into the Gateway Pod in the tenant namespace.

Create a private JSON input file with these fields.

| Field                                                      | Value                                                                                                                         |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `disposable`                                               | `true`                                                                                                                        |
| `kubeconfigPath`, `kubernetesContext`                      | Absolute kubeconfig path and the matching `k3d-*` context                                                                     |
| `apiUrl`, `serviceKeyFile`                                 | Loopback OCC API URL and path to a private file with the service API key                                                      |
| `namespaceId`, `configurationId`, `modelSourceId`, `model` | OCE Namespace, Configuration and Source IDs, and the model name                                                               |
| `harnessNamespace`, `gatewayNamespace`                     | Kubernetes namespaces for the Agent Pod and the Gateway Pod                                                                   |
| `gatewayClient`                                            | OpenShell Gateway connection settings                                                                                         |
| `expectedResources`                                        | Expected container requests and limits in Kubernetes notation. Include the ephemeral storage request `256Mi` and limit `1Gi`. |

For mutual TLS, set `gatewayClient.endpoint` to the HTTPS endpoint and supply
`gatewayClient.rootCertificatePath`. Set `gatewayClient.auth.mode` to `mtls`.
Use absolute paths for the root certificate and for `certificatePath` and
`privateKeyPath` in `gatewayClient.auth`.

The service key needs permission to read the Namespace, use the model Source,
manage the test Agent and grant its identity permission to operate that Source.
Enable runtime logs. Grant Agent `read` and `operate` and AgentRevision `read`.
The active revision must report only the Gateway as a container source and
a running Harness.
It also checks the Sandbox ID from the Pod against the OpenShell Gateway.

Disable OpenShell's `allow_driver_config` permission for the managed installation.
The test first deploys through OCE, then sends a negative-control create request
with caller driver config. That request must fail specifically because caller
driver config is disabled. Cleanup deletes the probe if the server unexpectedly
accepts it. Keep this installation disposable.

Set `OCC_TEST_OPENSHELL_RESOURCES_INPUT_FILE` to the path of a private JSON file.
Map `managed` to the absolute path of the input file, for example
`{ "managed": "/tmp/oce-test/managed.json" }`.

```sh
OCC_TEST_QA_MATRIX=1 OCC_TEST_QA_INSTALLATION=kubernetes \
  OCC_TEST_QA_PRESET=Codex OCC_TEST_QA_SCENARIOS=openshell-template-resources \
  OCC_TEST_OPENSHELL_RESOURCES_INPUT_FILE=/tmp/oce-test/resources.json \
  node --test tests/integration/qa-matrix-real.test.mjs
```

The scenario deploys an Agent through the API, compares its Pod resources,
reads and writes a workspace file, and completes a model
turn. Cleanup removes the test Agent, Role and grant. The prepared Source stays
in the Namespace.

Focused lifecycle tests additionally check missing or changed resource readback,
protobuf round trips, and refusal of managed sizing changes before update/start.
Those controlled responses are not cluster proof of failed replacement.
Run this scenario in the QA lane. Hosted advisory jobs do not prepare the required Installation.

## Provider replacement

The QA matrix no longer runs the Provider and Git replacement scenarios.
They used retired credential delivery paths. The
[earlier Provider procedure](https://github.com/openclaw/openclaw-enterprise/blob/67865414220f9d67820f165fe932fe23df025322/docs/testing/openshell-managed.md#provider-replacement)
and [Git replacement guide](openshell-git-replacement.md) describe those checks.
