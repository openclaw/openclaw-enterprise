---
kind: reference/ci
tags: [human_verified]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# Observability Demo

## Overview

Use Demo Observability Smoke to check the disposable monitoring chart and the
Grafana views backed by fixture metrics and OpenTelemetry Protocol (OTLP) logs
and traces.
The lane installs a real Kubernetes monitoring stack; its telemetry is test data.

<a id="when-it-runs"></a>

## Trigger

The workflow runs on pull requests and `main` pushes that match its path filters,
plus merge groups and manual dispatch. Filters cover the demo chart and guide, utility
source, tests and helpers, CI scripts/actions, and the lockfile.
It is separate from `CI Required` and is not a merge or publication gate.
Full Integration also selects this lane when `all` is requested.

## Scenarios

| Setup and action                                                                         | Expected outcome                                                                                                  | Test source                                                                   |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Render the chart with supported release names and values that resemble YAML scalars.     | Service names, identifiers, and Grafana URLs remain valid and aligned.                                            | [Chart tests](../../../tests/integration/observability-demo-chart.test.ts).   |
| Render the Grafana workload and check the demo guide's Helm install command and timeout. | Grafana's data volume is memory-backed. The guide uses `helm upgrade --install` with `--wait --timeout 10m`.      | [Chart tests](../../../tests/integration/observability-demo-chart.test.ts).   |
| Install the demo in k3d and send fixture telemetry.                                      | Grafana's Prometheus connection returns fixture metrics; dashboards exist and log queries return expected events. | [Kubernetes test](../../../tests/integration/observability-demo-k3d.test.ts). |
| Send a fixture trace with a forged Agent ID and content from an admitted Pod.            | Grafana's Tempo connection returns the trace with the Pod's Agent ID and drops the forged ID and content.         | [Kubernetes test](../../../tests/integration/observability-demo-k3d.test.ts). |
| Open the dashboard in Chromium, inspect log details, and apply a worker filter.          | Navigation and displayed log records match the expected queries; screenshots record the rendered views.           | [Kubernetes test](../../../tests/integration/observability-demo-k3d.test.ts). |

<a id="run-it"></a>

## Execution

For a hosted run, dispatch from the Actions page or the repository root:

```sh
gh workflow run observability-demo.yml --ref main
```

For local reproduction, follow the
[Kubernetes observability prerequisites](../local.md#kubernetes-observability-acceptance)
and use the shared [lane preparation and cleanup](run-lanes.md#results-and-cleanup)
with `k3d-observability-demo`. The manifest requires a disposable context and
explicit monitoring images. Keep other clusters and the default kubeconfig intact.

## Results and limits

For model-turn proof, prepare a disposable Kubernetes Installation with
[Agent tracing enabled](../../guides/observability/agent-tracing.md). Use full
sampling and forward the Tempo query port to `127.0.0.1`. Set
`OCC_TEST_FIRST_AGENT_TEMPO_URL` to that HTTP origin. Select the
[OpenClaw first-Agent test](../../../tests/integration/local-first-agent-real.test.mjs)
or the [Codex with OpenShell variant](../../../tests/integration/local-first-agent-openshell-k3d-real.test.mjs).
After the reply, the test queries Tempo for the Agent revision's completed turn
and checks the model span's observation unit.

To check the same turn through OCC, configure trace viewing in that disposable
Installation and set `OCC_TEST_FIRST_AGENT_TRACE_ADMIN_PASSWORD` to its existing
Local Setup Console administrator password. The OpenClaw first-Agent test signs
in a separate user, verifies that chat access alone fails, and checks the trace
list and timeline after the administrator delegates `read_traces`. Removing
the direct grant must refuse the next read.

The demo integration first uses the chart's namespace-scoped receiver. It then
applies the production Pod watch and RBAC and verifies that Tempo returns the
correct Agent identity for fixture traces from two Kubernetes namespaces.

For `observability/dashboard`, check **Demo Observability Smoke** and
`demo-results-k3d-observability-demo`. Full Integration uses
`full-results-k3d-observability-demo`. Both jobs run the chart and installed
tests in the same lane. A chart or guide check alone cannot pass the scenario.

After cleanup, the [lane action](../../../.github/actions/run-ci-lane/action.yml)
checks the PNG signature of each view from the installed test.
Open `logs-all-events.png`, `logs-details.png` and `logs-worker-filter.png` in
`demo-log-dashboard`. A missing view fails an otherwise successful job.
Failure diagnostics cannot replace a required image. The upload retains
available views and diagnostics for seven days.

This proves the demo's fixture ingestion and browser views, not production
telemetry from a deployed Agent fleet. Inspect the images as well as the job
conclusion when investigating rendering failures. Clean up run-owned resources
through the lane procedure after local failures.

### Console trace query verification

The PostgreSQL Platform CI lane starts a disposable Tempo container for the
scoped read case. Set `OCC_TEST_TRACE_TEMPO_CONTAINER=1` to use the same
container in a local test with Docker. The container uses the demo chart image and exposes TLS query
and OTLP HTTP ingest ports on loopback.

To run `tests/integration/postgres-agent-traces.test.ts` outside CI, use a migrated
[disposable PostgreSQL database](../postgresql.md#postgresql) and the
`occ_app` role. The default-off case needs no telemetry services. To run the
read and revocation case, also provide a disposable, empty Tempo instance with
a loopback TLS query port and a loopback OTLP HTTP ingest port. Use the Tempo
image pinned by the [demo chart](../../../deploy/helm/openclaw-observability-demo/values.yaml).

Set `OCC_TEST_TRACE_TEMPO_QUERY` to its HTTPS query origin and
`OCC_TEST_TRACE_TEMPO_INGEST` to its HTTP ingest origin. Set
`OCC_TEST_TRACE_TEMPO_CA` to its public CA PEM path and
`OCC_TEST_TRACE_TEMPO_TOKEN_FILE` to a local bearer token file. An
unauthenticated, isolated Tempo fixture accepts a synthetic token. The test
deploys Agents through the API, submits synthetic spans to Tempo, and verifies
OCC permissions, scoped search and its candidate limit, detail projection,
and access evidence. It
does not verify Gateway instrumentation or Red Hat tenant authentication.

## Files

- [Workflow](../../../.github/workflows/observability-demo.yml): exact triggers and artifact policy.
- [Manifest](../../../scripts/ci/test-suites/k3d-observability-demo.json): files, cases, images, and context requirements.
- [Chart tests](../../../tests/integration/observability-demo-chart.test.ts) and [Kubernetes test](../../../tests/integration/observability-demo-k3d.test.ts): scenario assertions.
- [Demo helper](../../../tests/helpers/observability-demo-k3d.ts): fixture stack and telemetry.
- [Demo Helm chart](../../../deploy/helm/openclaw-observability-demo): installed monitoring components.
