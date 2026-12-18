# Enable Agent turn tracing

Send sampled traces from managed Kubernetes Gateways to a private OpenTelemetry
Collector. Enable `gatewayManagedMode` on the Agent. The bundled Gateway image
includes `diagnostics-otel`. A custom Gateway image must include this plugin.
Query your trace backend by OpenClaw Enterprise Namespace, Agent, or Agent
revision.

The Gateway reports the activity it observes. Embedded OpenClaw can report
individual model requests and tool calls. A Codex model span describes an
app-server turn. For a separate OpenClaw worker, Gateway traces cover the
activity visible to the Gateway. The Collector attributes spans to the
sending Gateway Pod. Embedded OpenClaw shares that Pod and its network access.

## Prepare the receiver

Use [the shared Collector profile](../../../deploy/helm/openclaw-observability-demo/files/trace-collector.yaml)
as the starting configuration. Give the Collector a Kubernetes service account
with Pod read access in the sending namespaces. Allow direct ingress from the
Gateway Pods to its OTLP HTTP port. Pod association depends on the collector
seeing the sending Pod's connection address. Set the serving certificate and
key paths with `OCE_TRACE_TLS_CERT` and `OCE_TRACE_TLS_KEY`. Set
`OCE_TRACE_GATEWAY_NAMESPACE` for a namespace-scoped metadata watch and
`OCE_TRACE_BACKEND_ENDPOINT` to the backend's OTLP HTTP base URL. Keep backend
authentication in the Collector. For a disposable backend, use the
[observability demo](demo.md#try-agent-traces).

## Enable tracing

Set these values in the trusted Installation startup YAML. Use the name and
namespace of the receiver Service. The Service and selected receiver Pods must
accept OTLP over HTTPS on the same port.

```yaml
observability:
  tracing:
    enabled: true
    sampleRate: 0.10
    receiver:
      namespace: telemetry
      service: otel-traces
      port: 4318
      podLabels:
        app.kubernetes.io/name: otel-traces
      caConfigMap: otel-traces-ca
```

The Gateway connects to `https://otel-traces.telemetry.svc:4318/v1/traces` in
this example. The certificate must cover the Service DNS name. For a private
CA, create the public CA ConfigMap in the OCC release namespace, with key
`ca.crt`. Set `tracing.caConfigMap: otel-traces-ca` in Helm. With public trust,
omit the ConfigMap settings. Preserve any existing `observability.url` setting
to keep the external Console link available.

[Apply the Installation change](../deploy/production-upgrade.md#apply-other-installation-changes)
to restart the API and worker. Deploy a new revision of each Agent that should
trace. A new revision uses the current sampling fraction and destination.

## Verify or disable export

Send a turn to the deployed Agent. Search the backend for the `openclaw-gateway`
service and the `openclaw.agent.id` and `openclaw.revision.id` resource attributes.
If no trace appears during a controlled check, use `sampleRate: 1` on a new
revision. Run `openclaw status --all` inside the Gateway to see the local
exporter's redacted state. Check the Collector's receiver and exporter
diagnostics, the receiver certificate, Pod association, and ingress and egress
on the configured port. For failures before a Harness turn starts, check the
Gateway operational logs. Agent turns continue during trace delivery outages.

Set `observability.tracing.enabled: false`, apply the Installation change, and
deploy new revisions to remove tracing. Disable receiver ingress and its OTLP
listener to stop accepting spans before redeploying. The backend can retain
previous traces according to its own retention settings.
