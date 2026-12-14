# Qualify OpenShift restricted-v2

Install the candidate chart and controller in a disposable OpenShift project.
Use a fresh PostgreSQL database, approved immutable runtime images, and the
[admission identity settings](../guides/deploy/openshift.md). Keep the
initialization Job, and apply the
[ordinary tenant RoleBindings](../guides/deploy/production-agents.md#grant-tenant-rolebindings)
for the test Namespace. On clusters with an automatic SCC grant controller, use
an [operator-prepared tenant namespace](../reference/drivers/kubernetes-compute/networking-and-isolation.md#namespaces-and-isolation)
that the controller does not manage. Verify that its Agent ServiceAccounts do
not receive extra SCC grants. Use a verified private HTTPS origin and an
administrator service key for this test Installation.

For Codex, enable [private routing](../guides/deploy/workspace-routing.md) and
wait for the private Gateway to report `Programmed=True`. Verify that the
operator-managed Envoy data plane can run without an extra SCC grant before
starting the Agent check.

Select `OCC_TEST_QA_INSTALLATION=openshift`. Run once per compatible Installation
with `OCC_TEST_QA_PRESET=OpenClaw` and `Codex`, respectively. Set:

| Input                                                              | Value                                                              |
| ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `OCC_TEST_QA_OPENSHIFT_DISPOSABLE`                                 | `1` to confirm an isolated Installation.                           |
| `OCC_TEST_QA_OPENSHIFT_ORIGIN`                                     | Exact verified HTTPS origin of the API.                            |
| `OCC_TEST_QA_OPENSHIFT_INSTALLATION`                               | Expected Installation ID from `occ installation get`.              |
| `OCC_TEST_QA_OPENSHIFT_NAMESPACE`                                  | OpenShift project that contains the Helm release.                  |
| `OCC_TEST_QA_OPENSHIFT_TENANT`                                     | OCC Namespace name. Omit to select `default`.                      |
| `OCC_TEST_QA_OPENSHIFT_SERVICE_KEY_FILE`                           | Mode `0600` file with the raw disposable service key.              |
| `OCC_TEST_KUBERNETES_KUBECONFIG` and `OCC_TEST_KUBERNETES_CONTEXT` | Explicit cluster access for Pod inspection, exec, and replacement. |
| `OCC_TEST_QA_OPENAI_KEY_FILE`                                      | Protected file with an approved model API key.                     |
| `OCC_TEST_QA_OPENAI_MODEL` or `OCC_TEST_QA_CODEX_MODEL`            | Approved model ID for the selected preset.                         |

Unset `OCC_TEST_QA_MODEL_API_KEY` before you run this scenario. OpenShift QA
requires the key file and rejects the environment override before it writes to
the Installation.

Run from the repository root:

```sh
OCC_TEST_QA_MATRIX=1 OCC_TEST_QA_SCENARIOS=openshift-restricted-v2 \
  node --test tests/integration/qa-matrix-real.test.mjs
```

The scenario checks the admitted SCC, creates an Agent, and checks model replies
and retained session history and private workspace files across Pod replacement. It stops Agents it
creates. Dispose of the test Installation separately. If `RuntimeDefault`
blocks Codex startup, record the failure. Do not switch to a more permissive
SCC or disable containment to pass the test.
