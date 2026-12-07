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

Select `openshell-template-resources` to check actual Agent container sizing in
both integration modes. The input labels `operator` and `managed` select
`integrationMode: legacy` and `integrationMode: service`, respectively.
Prepare two disposable loopback k3d installations with
enforcing NetworkPolicies, this branch's API and worker, compatible OpenShell
APIs, and digest-pinned Codex and Gateway images. Use cgroup v2 nodes and omit
`policy.filesystem` so both Sandboxes use the
[default filesystem policy](../reference/drivers/openshell-sandbox/filesystem-policy.md).
Prepare a ready Namespace, a
Dedicated Codex Configuration and a ready TokenService Credential Source for
its model. Give the observer permission to list Pods and get
`sandboxes.agents.x-k8s.io` in the Harness namespace, and to list Pods and
exec into the Gateway Pod in the tenant namespace.

Create a private JSON file for each Installation. Include these fields.

| Field                                                      | Value                                                                                                                               |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `disposable`                                               | `true`                                                                                                                              |
| `kubeconfigPath`, `kubernetesContext`                      | Absolute kubeconfig path and the matching `k3d-*` context                                                                           |
| `apiUrl`, `serviceKeyFile`                                 | Loopback OCC API URL and path to a private file with the service API key                                                            |
| `namespaceId`, `configurationId`, `modelSourceId`, `model` | OCE Namespace, Configuration and Source IDs, and the model name                                                                     |
| `harnessNamespace`, `gatewayNamespace`                     | Kubernetes namespaces for the Agent Pod and the Gateway Pod                                                                         |
| `gatewayClient`                                            | OpenShell Gateway connection settings                                                                                               |
| `expectedResources`                                        | Expected container requests and limits in Kubernetes notation. Include the ephemeral storage request `256Mi` and limit `1Gi`.       |
| `expectedMounts`                                           | For the operator file, a nonempty array of approved mounts such as `{ "mountPath": "/sandbox/enterprise", "subPath": "workspace" }` |

For mutual TLS, set `gatewayClient.endpoint` to the HTTPS endpoint and supply
`gatewayClient.rootCertificatePath`. Set `gatewayClient.auth.mode` to `mtls`.
Use absolute paths for the root certificate and for `certificatePath` and
`privateKeyPath` in `gatewayClient.auth`.

The service key needs permission to read the Namespace, use the model Source,
manage the test Agent and grant its identity permission to operate that Source.
The test checks the Sandbox ID from the Pod against the OpenShell Gateway.

Disable OpenShell's `allow_driver_config` permission for the managed installation.
The test first deploys through OCE, then sends a negative-control create request
with caller driver config. That request must fail specifically because caller
driver config is disabled. Cleanup deletes the probe if the server unexpectedly
accepts it. Keep this installation disposable.

Set `OCC_TEST_OPENSHELL_RESOURCES_INPUT_FILE` to the path of a private JSON file.
In that file, map `operator` and `managed` to the absolute paths of the two input files.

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

The scenario deploys an Agent through the API, compares its Pod resources,
checks operator mounts, reads and writes a workspace file, and completes a model
turn. Inside the Sandbox, it reads `/sys/fs/cgroup/cpu.max` and `memory.max`
and compares them with the container limits. It requires `0::/` in
`/proc/self/cgroup`, a workload-scoped `cgroup2` mount at `/sys/fs/cgroup`
(mount root `/` in `/proc/self/mountinfo`, the shell's own PID listed in
`/sys/fs/cgroup/cgroup.procs`, and zero child cgroup directories under
`/sys/fs/cgroup`), and a denied write to the cgroup mount. A whole-core or
millicore CPU limit and a memory limit in bytes, `Ki`, `Mi` or `Gi` are
supported. Cleanup removes the test Agent, Role and grant. The prepared Source
stays in the Namespace.

Focused lifecycle tests additionally check missing or changed resource readback,
protobuf round trips, and refusal of managed sizing changes before update/start.
Those controlled responses are not cluster proof of failed replacement.
Run this scenario in the QA lane. Hosted advisory jobs do not prepare the required Installations.

## Provider replacement

The QA matrix no longer runs the Provider and Git replacement scenarios.
They used retired credential delivery paths. The
[earlier Provider procedure](https://github.com/openclaw/openclaw-enterprise/blob/67865414220f9d67820f165fe932fe23df025322/docs/testing/openshell-managed.md#provider-replacement)
and [Git replacement guide](openshell-git-replacement.md) describe those checks.
