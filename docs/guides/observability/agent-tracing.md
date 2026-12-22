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
as the Collector configuration. Give the Collector its own Kubernetes service
account. Choose the Pod watch and bind the corresponding read permissions.

| Sending Gateway namespaces | `OCE_TRACE_GATEWAY_NAMESPACE`                                                                          | Pod permissions                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| Two or more namespaces     | Set the environment value to the empty string. The Collector watches matching Pods across the cluster. | Bind a ClusterRole with `get`, `list`, and `watch` on core `pods` using a ClusterRoleBinding. |
| One namespace              | Set the environment value to the Kubernetes namespace name.                                            | Bind a Role with the same permissions using a RoleBinding in that namespace.                  |

With a cluster-wide watch, namespace RoleBindings alone cannot authorize the
Collector's cluster-wide Pod list request. The Collector watches Pods with
`openclaw.dev/workload-role: gateway` and `openclaw.dev/trace-export: enabled`.
Allow direct ingress to the OTLP HTTP port only from those Pods in the approved
sending namespaces. Pod association depends on the Collector seeing the sending
Pod's connection address. The Collector drops spans when it cannot identify the
sending Gateway.

Set the serving certificate and key paths with `OCE_TRACE_TLS_CERT` and
`OCE_TRACE_TLS_KEY`. Set `OCE_TRACE_BACKEND_ENDPOINT` to the backend's OTLP HTTP
base URL. Keep backend authentication in the Collector. The
[observability demo](demo.md#try-agent-traces) uses the one-namespace setup.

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

## View traces in the OCE Console

With an Installation administrator account, configure a private Tempo query
endpoint that exposes TraceQL search and the v2 trace API. Use a Tempo tenant
that receives this Installation's attributed spans. Grant the OCC API's
identity read access to that tenant. Give the Collector a separate write
identity. Red Hat documents both grants in
[Set up tenant access control](https://docs.redhat.com/en/documentation/red_hat_openshift_distributed_tracing_platform/3.11/install-distr_tracing_tempo_configuring_permissions_tenants).

On OpenShift, use the Tempo Gateway tenant query prefix, ending in
`/api/traces/v1/<tenant>/tempo`. In Helm, set `tracing.queryCaConfigMap` to
the release Namespace ConfigMap with the gateway's service CA under `ca.crt`.
The following Installation settings use the existing API Pod service account
token as the read credential.

```yaml
observability:
  traceView:
    endpoint: https://tempo-example-gateway.telemetry.svc:8080/api/traces/v1/oce/tempo
    tenant: oce
    tokenFile: /var/run/secrets/kubernetes.io/serviceaccount/token
    caFile: /etc/openclaw/trace-query/ca.crt
```

Set `tracing.queryTokenSecret` if the query identity uses an operator-managed
bearer token. Put it in the Secret's `token` key and set `tokenFile` to
`/etc/openclaw/trace-query/token`. With a public CA, omit `caFile` and the
ConfigMap setting. Apply the Installation change to restart the API. Query
configuration applies to existing revisions and their retained traces.

Grant `read_traces` in a binding to the specific Agent. You can bind a
user or their Group. The user also needs Agent `read` and AgentRevision
`read` for the version they inspect. Chat access alone does not grant trace
access. On a shared Agent, trace readers can see sampled turns from other users.

Open a deployed version, choose **Traces**, and select a turn to see span phases
and timing. The search checks up to ten sampled traces. When it reaches that
limit, shorten **Window length** or enter an earlier **End time** to inspect
more of the period. An empty window can mean that no sampled turns reached
Tempo or that their retention period expired.

Omit `traceView` to disable Console querying. If the query service fails, the
tab reports an unavailable backend and Agent execution continues. The API
loads optional query credentials when a user reads traces. Check Tempo's
gateway certificate, tenant read grant and the Collector's export before retrying.
