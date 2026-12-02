# Verify Kerberos service access

Select the exclusive QA scenario `platform-kerberos` with
`OCC_TEST_QA_MATRIX=1`, `OCC_TEST_QA_INSTALLATION=kubernetes`, and
`OCC_TEST_QA_PRESET=Codex`. Install the pinned Envoy Gateway and cert-manager controllers for private routing. Use the loopback cluster, seccomp profile, proxy
source CIDRs, and immutable Gateway and Agent images from
[Kubernetes model turns and Secrets](kubernetes.md#kubernetes-model-turns-and-secrets).
Pass the node-local seccomp profile and the proxy source CIDRs through
`OCC_TEST_KUBERNETES_CODEX_SECCOMP_PROFILE` and
`OCC_TEST_KUBERNETES_PLUGIN_STATUS_PROXY_CIDRS`. Set
`OCC_TEST_PRODUCTION_CONTROLLER_IMAGE` to the controller built from the
checkout. Build `deploy/runtime/platform-kerberos` and
`tests/fixtures/platform-kerberos`. Import both images and set their immutable
references in `OCC_TEST_PLATFORM_COMPANION_IMAGE` and `OCC_TEST_PLATFORM_REALM_IMAGE`.
Provide an authorized `OPENAI_API_KEY` and `OCC_TEST_OPENAI_MODEL` to the test process.
The fixture selects the official HTTPS Responses endpoint for model traffic.
The Gateway connects to the authenticated Codex app server over WebSocket.

```sh
OCC_TEST_QA_SCENARIOS=platform-kerberos node --test tests/integration/qa-matrix-real.test.mjs
```

The scenario installs the Helm controller and PostgreSQL. It creates a
disposable MIT KDC and a service that requires HTTP Negotiate. A service receipt
must match the fresh nonce returned by the model turn. Direct container access
proves only that the Harness can use its ticket. Verify that the Harness cache
has exactly the approved HTTP service ticket and no ticket-granting ticket.
Check renewal, reacquisition, withdrawal of a signed binding after a worker
restart, and cleanup separately. The scenario removes the Helm releases,
test tenant, and KDC. Delete the
disposable cluster to remove any default Namespace that bootstrap created.

The same scenario also uninstalls the Driver across two Namespaces. It races a
deployment with uninstall, removes the disposable worker's tenant RoleBinding
to cause a real cleanup failure, restarts the worker, restores access, and retries.
It checks companion and projected-keytab removal, absence of lease Secrets,
source-keytab preservation, an unrelated Agent, repeated completion, and restart
with unchanged static Driver configuration. This requires the runtime prerequisites
above; PostgreSQL-only tests do not establish these Kubernetes outcomes.

`tests/integration/postgres-platform-uninstall.test.ts` runs in
`postgres-application`. It exercises the real API, IAM, database locks, queue, and
worker across failure and restart. Its passive Driver and Compute participants
prove lifecycle coordination; they do not prove Kubernetes deletion or ticket
behavior. Follow [PostgreSQL setup](postgresql.md) to run it in an owned database.
