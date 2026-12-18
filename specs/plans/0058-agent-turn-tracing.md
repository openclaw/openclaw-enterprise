# Implementation plan for Agent turn tracing

- **ID** `TASK-0058`
- **Delivery status** In progress
- **Authority** [Platform design](../../docs/design.md#implementation-status) and [operational observability](../../docs/guides/observability.md)
- **Source baseline** `f95e8a9fb519efb5aafcdda6f9112c17be8057f3`

## Outcome and scope

An Installation operator can enable sampled OpenTelemetry traces for managed
Kubernetes Gateways and find a successful, slow, or failed turn in the operator's
trace backend by Namespace, Agent, and Agent revision. The Gateway reports turn
duration and outcome and the model and tool activity it observes. Embedded
OpenClaw model timing covers individual requests. Codex model timing covers the
app-server turn. Use the [first-Agent workflow](../../docs/guides/deploy/deploy-first-agent.md)
for acceptance with both Harnesses. The disposable observability demo provides
the same trace path to Grafana for local testing and walkthroughs.

The existing Helm and Agent deployment owners implement this follow-up to
[RFC-0012](../rfcs/0012-production-observability.md), which covered metrics and
logs and scoped tracing separately. This is a standalone plan under the current
architecture. Use the existing Driver contracts and the ordinary Agent deploy
operation. A Driver contract change discovered during implementation requires
an RFC submitted for review before coding that change.

## Contract and source touchpoints

- **Installation operator.** Tracing defaults to off. Enable it in trusted
  Installation configuration with a receiver and a sampling fraction from zero
  to one. Apply changes through the normal controller configuration restart
  and Agent redeploy. Keep settings consistent for a revision across retries and
  Pod replacement. To stop accepting new spans before redeploying Agents, disable
  the receiver and withdraw its ingress grant.
- **Gateway.** The supported path is the OCE-packaged `diagnostics-otel` extension
  sending traces over OpenTelemetry Protocol (OTLP) with HTTP and Protobuf to a
  private, approved Collector with verified TLS. OpenClaw Control Plane (OCC)
  owns the effective destination, signal selection and content
  policy. A Namespace Configuration, plugin setting, or runtime environment
  override cannot redirect this telemetry or enable content capture. Give the
  Gateway the public CA certificate it needs to verify the receiver. The
  Collector owns any backend credential.
- **Collector.** Reuse an operator-managed OpenTelemetry Collector with a shipped
  traces-only configuration, also used by the demo. Derive Namespace, Agent and
  revision IDs from the sending Gateway Pod's Kubernetes identity. Discard
  telemetry with unresolved workload identity. Forward reviewed span names,
  timing, status codes and metadata. Exclude prompts, responses, tool arguments
  and output, credentials, raw session identifiers, and free-form error text.
  Export is best effort. Report delivery failure through existing operational
  diagnostics or Collector health metrics. Bound queues, timeouts and retries
  so receiver downtime does not prevent Gateway startup or Agent turns.

## Implementation

### 1. Qualify and package the native exporter

- Check the extension at the [pinned source commit](../../deploy/runtime/openclaw-source.json).
  Use its [span catalog](https://github.com/openclaw/openclaw/blob/779f305ee1e9edfaad4152e807ba914631960df9/docs/gateway/opentelemetry/spans-and-events.md)
  to identify run, model and tool spans. Capture actual wire output for a normal
  and a failed Dedicated Codex turn. Check how the Gateway reports turn errors,
  which spans share a trace, which attributes can carry text, and how the
  exporter reports an unreachable receiver. Use these results to define the
  supported operator view and enforce the export boundary before release.
- Bundle the plugin and its dependencies with the existing pinned Gateway build
  in the [runtime Dockerfile](../../deploy/runtime/Dockerfile) and
  [asset builder](../../scripts/build-runtime-assets.ts). Exercise load and export
  from the assembled image. Follow the
  [image verification workflow](../../.agents/skills/local-dev/references/image-version-verification.md)
  when changing the default image reference.

### 2. Connect the normal Agent deployment and receiver

- Parse the opt-in, private Service destination, trust reference and sample rate
  in [trusted Installation composition](../../apps/controller/src/composition/installation-config.ts).
  Reject invalid settings during configuration loading. Use the existing
  [Agent configuration snapshot](../../packages/occ/src/agent-harness-topology.ts)
  and [Kubernetes Compute rendering](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
  to set the effective plugin and exporter configuration for the revision. Keep
  logs, metrics and content capture disabled in the extension. Check precedence
  for plugin allow/deny lists, native diagnostics fields and `OTEL_*` environment
  before the Gateway starts. Surface incompatible plugin configuration during
  deployment with a diagnostic the operator can act on. Keep credentials out of
  the saved Configuration and Agent revision.
- Grant egress from the selected Gateway workloads to the exact Collector
  namespace, Pod selector and port. Restrict receiver ingress to the matching
  Gateways. Reuse Kubernetes Compute ownership and reconciliation for
  revision-scoped policy. Check the effective allow and deny paths with real
  NetworkPolicy enforcement. Keep separate Harness workloads outside this route.
- Ship the Collector profile with bounded delivery and a trace-specific filter.
  Keep the backend destination and authentication in the Collector's protected
  configuration. Associate a direct Kubernetes peer with its Pod before batching,
  replace claimed identity attributes with platform labels, and reject ambiguous
  or missing identity. Restrict metadata access to the Pod reads this association
  needs. Prove source association on the supported network path. Review fields at
  the Gateway-to-Collector hop as well as the backend export. Surface enough
  health information to tell disabled tracing from exporter or receiver failure
  without including payloads or credentials.

### 3. Add traces to the observability demo

- Extend the [separate demo Helm chart](../../deploy/helm/openclaw-observability-demo)
  with single-process Grafana Tempo, a digest-pinned image, and bounded disposable
  storage and retention. Install the shared trace Collector profile for demo use.
  Keep its OTLP receiver, Tempo ingestion and queries private. Allow the
  Collector to send to Tempo and Grafana to query it on their respective ports.
  Use release-scoped names and labels. Keep the existing Prometheus and Loki
  views available.
- Provision a Tempo data source and add a **Traces** link on the existing Grafana
  landing page. Document how to connect a disposable OCE Installation using the
  production trace settings and demo receiver trust, set sampling to 100% for the
  walkthrough, deploy an Agent, send a turn, and open the trace in Grafana Explore.
  Give an example TraceQL query by Agent and revision. Add recovery and removal
  steps that disconnect trace export before deleting the demo release.

### 4. Document operating and support limits

Update the [observability overview](../../docs/guides/observability.md),
[production settings](../../docs/reference/settings/production.md), and
[demo guide](../../docs/guides/observability/demo.md). Add a source-backed flow for
Gateway export, Collector identity and filtering, and receiver failure. Update
the architecture's application tracing status and link to the owning guide.
Document activation, withdrawal, troubleshooting, and the exact coverage the
protected Agent run demonstrates.

## Verification

| Required outcome                                                                                        | Verification path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Result                                                                                                                                |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| A real turn from each Harness produces a trace with timing, outcome and the correct Agent and revision. | Extend the [protected Kubernetes first-Agent workflow](../../tests/integration/local-first-agent-openshell-k3d-real.test.mjs) with Helm-installed OCC and PostgreSQL, OpenShell, digest-pinned runtime images, and existing authorized model credentials. Run the same check with the [Embedded OpenClaw first-Agent workflow](../../tests/integration/local-first-agent-real.test.mjs). Deploy through OCC and query the trace backend before and after revision cutover. After a successful turn, interrupt only the test Agent's approved model route and verify that the failed turn is visible. | Dedicated Codex turns and cutover passed on ARM64 k3d before the scope change. See the delivery record for current evidence.          |
| The data and network boundaries hold.                                                                   | In disposable k3d with enforcing NetworkPolicies, check successful delivery from an approved Gateway and denial from a Harness and an unrelated Pod. Check that forged identities and sensitive sentinel fields cannot reach the backend. Confirm off-by-default behavior, rejected overrides, and withdrawal of receiver access.                                                                                                                                                                                                                                                                    | Live Gateway export, content filtering, workload attribution, and denial of an unlabeled Pod passed. The remaining cases are pending. |
| Telemetry outages leave Agent execution available.                                                      | Interrupt the receiver during a real Dedicated Codex run. Start a replacement Gateway while the receiver is down and observe a successful turn and a bounded delivery failure signal. Restore the receiver and fetch a new trace.                                                                                                                                                                                                                                                                                                                                                                    | Replacement startup, model execution, and trace recovery passed on ARM64 k3d.                                                         |
| The demo ingests and displays traces without model credentials.                                         | Extend the [demo integration test](../../tests/integration/observability-demo-k3d.test.ts) and its [CI lane](../../scripts/ci/test-suites/k3d-observability-demo.json). Use an explicitly admitted fixture Pod to send OTLP through the shared Collector into installed Tempo. Filter by Agent and open a trace in Grafana. Keep the metric and log checks. Fixture results establish demo ingestion and display.                                                                                                                                                                                    | Passed on ARM64 k3d                                                                                                                   |

## Delivery record

The implementation includes [operator setup](../../docs/guides/observability/agent-tracing.md),
the [Gateway-to-backend flow](../../docs/flows/agent-turn-tracing.md), and
[Tempo in the demo](../../docs/guides/observability/demo.md#try-agent-traces).
Typecheck, workspace isolation, docs, and the startup and demo chart suites
passed during local development. The live demo integration ran the pinned chart
images on ARM64 k3d. Grafana returned the trace with the Pod's Agent identity
and omitted the forged identity, content sentinel, and free-form status message.
The receiver blocked a Pod without the Gateway labels in the same namespace.
The same run passed the metric, log, and browser checks.

On the same ARM64 Podman VM, a separate k3d cluster ran Helm-installed OCC and
PostgreSQL with OpenShell 0.1.11. The checkout was `f95e8a9fb519` with this
implementation applied. The controller and Gateway manifest digests inside k3s
were `sha256:f7d9cda23be42bd3cbabb4e7b4ebbd82dc5a5ddc43b00de09edeb69f672ef030`
and `sha256:f738c01c77abcd2f9dd197aa03742fe07e8b9d2068be034d260bdc825186bba4`.
The Gateway bundled the pinned OpenClaw commit and resolved all 14 extension
dependencies. OCC deployed the Agent with an exact static model Connection
Template. Real model turns resolved to a completed Harness span with positive
duration in Grafana before and after OCC Stop and redeploy. The real prompt
sentinel did not appear in Tempo. The first trace displayed the run, Harness,
and model spans in Grafana Explore.

With the receiver scaled to zero, a replacement Gateway started and completed a
real model turn. After receiver recovery, Grafana returned a fresh trace for
that revision. The checked-in protected workflow contains the trace assertion
for a configured Tempo endpoint.

A separate interruption of the test Agent's Harness transport prevented a reply
before a model turn began. Tempo showed no failed-turn span for that request.
Restoring the route allowed another successful turn and trace. Provider-side
model failure and exporter retry bounds remain unverified.

The refresh built ARM64 images from Enterprise base `538d4a9f6f92` with this
implementation applied and OpenClaw pinned to `bdc11ab2ebbe`. The controller and
runtime manifests installed in k3s were
`sha256:45a367fac6a55aaca36b9644ad6efaaaa2e6c8427642c3452fbe773748f1ef17`
and `sha256:bff4e499ccaddeaa9dee4dcc7d20ffefad87f9188ade30c1c34d7c58a99e5d5e`.
The refreshed runtime resolved all 14 extension dependencies. The focused
startup, chart, and Compute suites passed 506 cases. The macOS runner skipped
one Linux argument-limit case. The separate live demo suite passed.

The refreshed Helm and OpenShell deployment completed a real turn with tracing
off and Tempo returned no trace for that revision. After opt-in, Grafana showed
the Harness and model spans and Tempo omitted the prompt sentinel. A replacement
Gateway completed a turn while the Collector was down, and a fresh trace appeared
after recovery. Stopping the traced revision deleted its owning ConfigMap and
Kubernetes removed the dependent NetworkPolicy. A turn on the next revision
appeared under its new revision ID. Native AMD64 qualification remains pending.

The harness-agnostic controller built from `3b47b9dbccdb` passed 602 focused
cases with three skips. On ARM64 k3d, its Helm-installed OCC deployed a fresh
Dedicated Codex Agent using the previously qualified runtime image. A real
turn reached Grafana under the new revision ID with a completed Harness span,
a model span with the `turn` observation unit, and no prompt sentinel.
The ARM64 runtime built from `3b47b9dbccdb` produced the same configuration
schema as the regenerated snapshot from the CI Image Runtime Startup lane.

## Manual Notes

## Changelog

- 2026-12-18. Expanded the scope to managed Gateways for both OpenClaw and Codex.
- 2026-12-16 22:53 UTC. Drafted the plan from `f95e8a9fb519` and the pinned upstream extension.
