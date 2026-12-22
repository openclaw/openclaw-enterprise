---
created: 2026-12-16
updated: 2026-12-21
last_updated_session: authoring-run/a81b1448-b4eb-4571-b651-514cb41be063
---

# Agent turn tracing flow

## Overview

When an Installation operator enables tracing, Kubernetes Compute prepares
managed Gateways with native OpenTelemetry diagnostics. The approved Collector
assigns workload identity and forwards selected span metadata to the operator's
trace backend. When the Installation configures a Tempo query endpoint, a caller
with Agent trace access can inspect retained trace metadata in the Console.

## Entry Points

- Trigger. The operator applies trusted Installation configuration and deploys a
  managed Agent revision through the normal authorized workflow.
- `apps/controller/src/composition/installation-config.ts:loadStartupConfigurationSnapshot`
- `apps/controller/src/drivers/compute/kubernetes/index.ts:prepareRevision`
- `apps/controller/src/http/agent-traces.ts:handleAgentTraces`

## Flow

```mermaid
graph TD
  A["Authorized Agent deployment"] --> B["Read Installation tracing settings"]
  B --> C{"Tracing enabled for Gateway?"}
  C -->|"Yes"| D["Save receiver and sampling in the revision ConfigMap"]
  C -->|"No"| E["Start Gateway without managed export"]
  D --> F["Grant exact Collector egress and start Gateway"]
  F --> G["Export sampled turn spans over HTTPS"]
  G --> H{"Collector identifies Gateway Pod?"}
  H -->|"Yes"| I["Filter span metadata and forward to backend"]
  H -->|"No"| J["Discard the spans"]
  I --> K["Tempo retains spans"]
  L["Open Traces for an Agent version"] --> M{"OCC admits trace read?"}
  M -->|"Yes"| N["Query the Installation's Tempo tenant"]
  N --> K
  N --> O["Verify span scope, audit, and return timing"]
  M -->|"No"| P["Return unavailable or denied"]
```

## Execution Trace

### 1. Load the operator's settings

`apps/controller/src/composition/installation-config.ts:traceConfiguration`
validates the opt-in, sampling fraction, and receiver. For private trust, the
chart mounts the named public CA ConfigMap into the API and worker. Composition
loads the CA and injects the destination into bundled Kubernetes Compute.

### 2. Prepare the Gateway revision

`apps/controller/src/drivers/compute/kubernetes/index.ts:gatewayTraceSnapshot`
copies settings and any public CA into the revision's immutable Gateway
ConfigMap. The same preparation serves Embedded OpenClaw and Gateways paired
with a separate Harness. Kubernetes Compute counts these fields when it checks the ConfigMap
size during admission and preparation. A retry reads the saved receiver and
sampling fraction. `gatewayTraceDocument` applies the native extension settings.
`writeGatewayDeployment` reconciles the NetworkPolicy for this revision's
Gateway and mounts the public CA when needed. When the Gateway uses a channel
proxy, the receiver's exact host and port bypass that proxy so the Collector
can identify the sending Pod. Kubernetes removes the policy when revision retirement
deletes its owning ConfigMap.

### 3. Export and attribute a sampled turn

`deploy/helm/openclaw-observability-demo/files/trace-collector.yaml:1`

The pinned Gateway extension sends OTLP/HTTP to the Service DNS name. The
[Collector profile](../../deploy/helm/openclaw-observability-demo/files/trace-collector.yaml)
clears caller-supplied resource attributes, associates the direct connection
with a Gateway Pod, and copies the platform's Namespace, Agent, and revision
labels. A single namespace watch uses a Role. A receiver that serves multiple
Kubernetes namespaces watches matching Pods across the cluster with a ClusterRole.
It drops unidentified spans and restricts forwarded span names and attributes.
Embedded OpenClaw shares the Gateway Pod identity. Separate
Harness processes have distinct identities and the policy grants egress to the
Gateway Pod. The Collector queues eligible spans and retries within its delivery
limits. The backend owns storage, retention, and backend reader access.

### 4. Read permitted traces from the Console

`apps/controller/src/http/agent-traces.ts:handleAgentTraces` uses
`packages/occ/src/agent-runtime-observations.ts:authorizeAgentTraceRead` to
check Agent `read`, Agent `read_traces`, and AgentRevision `read`. The IAM
Driver requires a binding to the selected Agent for `read_traces`. OCC verifies
that the revision belongs to the Agent. The trace reader is optional and uses the
Tempo tenant and credential from trusted startup configuration.

`apps/controller/src/backends/agent-traces/tempo.ts:createTempoTraceReader`
searches by Namespace, Agent, and revision. It requests up to ten candidates
for the time window. The list sets `limitReached` when the candidate batch is
full, even if it omits a candidate after scope verification. A trace ID lookup
verifies that every returned span group belongs to the requested scope. OCC returns approved phase names,
timing, outcomes, and relationships after checking the grants again and
writing an attributed access record. When a trace read receives a permission
refusal, the Console clears the trace list and timeline. If any trace read
succeeded on that version, the next Agent tab change reloads the page and
checks access before showing data.

## Debugging and Verification

Check the [Agent tracing procedure](../guides/observability/agent-tracing.md#verify-or-disable-export)
for receiver reachability, sampled turns, and backend queries. The
[demo integration test](../../tests/integration/observability-demo-k3d.test.ts)
uses synthetic OTLP from an admitted fixture Pod to check the Collector filter
and Grafana's Tempo data source.

## Related docs

- [Agent tracing settings and setup](../guides/observability/agent-tracing.md)
- [Try Agent traces in the demo](../guides/observability/demo.md#try-agent-traces)
- [Common operational logging](common-logging.md)

## Manual Notes

## Changelog

- 2026-12-21 14:41: Added the optional Tempo read and Console authorization flow. (authoring-run/a81b1448-b4eb-4571-b651-514cb41be063 - e0d1b57fd7)

- 2026-12-18 12:00: Cover trace attribution across Gateway namespaces and compose the channel proxy bypass. (authoring-run/745116fc-8fa8-4222-9c1e-a88b6a597db4 - 0338ab9dec)
- 2026-12-18 11:26: Use the shared Gateway tracing path for OpenClaw and Codex. (authoring-run/679a65db-469b-4dc7-8ca2-5b0dcf70cde6 - 942f8b54af)
- 2026-12-16 18:07: Documented revision-scoped Gateway tracing and Collector export. (authoring-run/bd54e1cb-ea68-45f9-9aaf-ebd51030f3ce - f95e8a9fb519)
