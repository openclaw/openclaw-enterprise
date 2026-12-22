---
status: Proposed
implementation_status: Implemented
author: russellb
---

# Proposal: View Agent traces in the Console

- **ID** RFC-20261221-agent-traces-in-console
- **Created** 2026-12-21
- **Last updated** 2026-12-21
- **Related** [Agent turn tracing](../plans/0058-agent-turn-tracing.md) and [production observability](0012-production-observability.md)

<a id="problem-and-decision"></a>

## Summary

A user investigating a slow or failed Agent turn can open **Traces** on a deployed
Agent version in the OpenClaw Enterprise (OCE) Console. The tab lists recent
sampled traces and shows a timeline for a selected trace. An Installation
administrator enables the tab by configuring a trace query backend and delegates
access through an exact-Agent grant. Collection and Console viewing are
independent options. An Installation can run with neither configured.

## Motivation

[Agent turn tracing](../../docs/flows/agent-turn-tracing.md) already exports
sampled traces from managed Kubernetes Gateways. The Collector assigns trusted
Namespace, Agent, and revision identifiers and sends approved metadata to an
operator-owned backend. The operator currently searches that backend with its own
access rules. An Agent user needs a way to investigate timing or failure from
Agent detail using their OCE permissions.

<a id="scope"></a>

## Goals

- Give authorized users a version-scoped list and waterfall of captured turn
  spans. Show time, observed duration, outcome, and the phases captured by the
  Gateway.
- Use an operator-provided Tempo query service. Qualify the Red Hat build of
  OpenTelemetry Collector and Red Hat OpenShift distributed tracing platform
  TempoStack as the OpenShift path.
- Keep trace collection and query availability outside Agent deployment,
  execution, and OpenClaw Control Plane (OCC) readiness.

<a id="design"></a>

## Proposal

### Installation and OpenShift integration

The operator configures the existing Gateway export separately from the new
query connection. Gateways send OTLP/HTTP over TLS directly to the Collector
Service. On OpenShift, the operator uses an `OpenTelemetryCollector` instance
with the [OCE attribution and filtering policy](../../deploy/helm/openclaw-observability-demo/files/trace-collector.yaml).
The Collector uses the sending Pod's connection address to establish identity.
It exports to a Tempo tenant designated for that Installation using a write
identity. The operator controls ingestion into that tenant so that keys
used for attribution come from the approved pipeline.

[Red Hat's tenant configuration](https://docs.redhat.com/en/documentation/red_hat_openshift_distributed_tracing_platform/3.11/install-distr_tracing_tempo_configuring_permissions_tenants)
supports separate access for writing and reading traces. OCC uses its own
read-only identity for the designated tenant and connects to the private Tempo
query endpoint with verified TLS. Trusted Installation startup configuration
selects the endpoint, tenant, CA, and mounted credential file. On OpenShift the
file holds the OCC service account token for the Tempo tenant. The API
builds a Tempo adapter only when query configuration is present. It validates
local settings at startup and contacts the backend on a trace request. The
API uses its existing control-plane egress. Configure Tempo ingress to allow the
OCC API to reach the query gateway. The endpoint and credentials stay server-side.
Operators install the add-ons and manage trace retention and storage.

### Architecture

Solid arrows show the existing export path. Dashed arrows show the proposed
Console path. The Red Hat deployment of the export path requires qualification.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    lineColor: "#8B949E"
  flowchart:
    curve: linear
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
---
flowchart TB
  Gateway["<b>Managed Gateway</b><br/>Sampled turn spans"]
  Collector["<b>OTel Collector</b><br/>Pod identity and filtering"]
  Tempo["<b>Tempo tenant</b><br/>Storage and queries"]
  Console["<b>OCE Console</b><br/>Agent version and Traces"]
  API["<b>OCC API</b><br/>IAM and trace reads"]

  Gateway -->|Send OTLP| Collector
  Collector -->|Write approved spans| Tempo
  Console -.->|Request trace data| API
  API -.->|Query with read access| Tempo

  classDef export fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  classDef external fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  class Gateway export
  class Collector,Tempo external
  class Console,API pending
```

### Read a version's traces

Agent detail uses its [current permission response](../../packages/contracts/src/api/resources.ts)
and Installation availability to show **Traces**. OCC resolves the selected
revision within the requested Namespace and Agent. On each list and detail
request, the selected IAM Driver checks Agent `read`, the new `read_traces`
action on that Agent, and `read` on the selected AgentRevision. Applicable
Restrictions take precedence. OCC records attributable access and denial
evidence without trace payloads.

Bind `read_traces` on the specific Agent in its Namespace, either to an
identity or to an applicable Group. An Installation-wide or Namespace-wide
binding cannot grant the action. The grant covers captured activity from
anyone using the Agent on versions the viewer can read. Chat access through
`interact` alone leaves the tab unavailable.
A future “my turns” view needs a trusted link between an initiating Principal
and a trace. The [current Collector attributes spans to Pods](../../docs/flows/agent-turn-tracing.md#3-export-and-attribute-a-sampled-turn).

OCC builds queries from its resolved Namespace, Agent, and revision IDs. The
backend adapter supplies attributable results for the list. OCC checks their
scope before returning summaries and derives summaries from verified spans.
For a timeline, OCC verifies the scope of each returned span and refuses traces
with mixed or missing scope. Each request limits its lookback, results, response
size, and time spent on the backend. OCC returns approved phase names, timing,
relationships, and recognized outcomes. The Console distinguishes an empty
sampled window from a query outage and clears the trace view if access is
withdrawn. Agent turns continue during Collector or Tempo outages.

## Interface changes

### APIs

Add two authenticated reads under the Agent deployment route. The list accepts
`minutes` from 1 to 1,440 (default 60) and optional `before` as Unix milliseconds.
Tempo returns up to ten candidates. When that batch is full, OCC sets
`limitReached`, including when scope checks withhold a candidate. The Console
lets users shorten the window or set its end time. The detail takes a trace ID
and returns timeline data. Add trace-view availability to the Console's Agent permission
response. Use the existing response envelopes and distinguish a disabled
integration, an empty result, and an unavailable backend.

### IAM

Add `agent:read_traces` as a delegable and restrictable action. The other required
grants use their current meanings. [Permission actions](../../packages/contracts/src/index.ts)

### Database entities

Extend the existing [IAM restriction action constraint](../../packages/occ/src/state/postgres-schema.ts)
for `read_traces`. Existing IAM policy storage holds grants. Tempo stores spans.

### Driver contracts

The [IAM Driver](../../docs/reference/drivers/iam.md) accepts `read_traces`
for Agent authorization and grant coverage. Both require a binding to the
specific Agent. The controller's internal
trace query interface receives the authorized scope and returns typed results.
The Tempo adapter owns backend queries, transport, and authentication.

## Simplifications

The existing [external observability link](../../docs/flows/platform-console/observability-link.md)
can open the operator's viewer. That viewer applies its own access policy.
A narrowly scoped OCC read adds the per-Agent decision to the Console and
uses the operator's current trace store. Operators can use the
[OpenShift Console trace plugin](https://docs.redhat.com/en/documentation/red_hat_openshift_distributed_tracing_platform/3.11/observe-distr_tracing_tempo_coo_ui_plugin)
to investigate the same tenant under OpenShift permissions.

## Acceptance criteria

- **AC-1 — OpenShift workflow.** In a disposable
  [OpenShift Installation](../../docs/guides/deploy/openshift.md) with the Red Hat OpenTelemetry and Tempo Operators, deploy a managed Agent and
  send a real turn. A signed-in user with grants on that Agent and revision
  can find the sampled trace and open its waterfall. Verify attribution across
  a revision change and confirm the trace response omits prompt and tool input
  sentinels.
- **AC-2 — Access boundaries.** Using real OCC authorization and a populated
  Tempo tenant, verify that a chat user cannot list traces or open a known trace
  ID with only a Namespace-wide trace grant. A trace reader cannot read another
  Agent or a restricted revision. A mixed-scope trace is refused. Verify that
  revocation stops the next request and that read and denial evidence is
  attributable.
- **AC-3 — Optional operation.** Install OCE with both features off and verify
  Agent deployment and a turn without Collector or Tempo resources. With both
  features on, interrupt the Collector and verify that the Agent completes a
  turn and the Console can still read retained traces. Then interrupt Tempo and
  verify that the Console reports unavailable traces while the Agent still
  completes a turn. Restore both services and verify that the view recovers.
- **AC-4 — Search limit.** Populate a time window with more than ten matching
  traces. Verify that the list signals its limit. Query a shorter window at the
  same end time and verify that it returns only the traces in that window.

## Delivery and verification

The [RFC review](https://github.com/openclaw/openclaw-enterprise/pull/8993)
covers the IAM contract. The [implementation plan](../plans/20261221-agent-traces-in-console.md)
covers the query adapter, Console tab, and OpenShift qualification. [PR #8902](https://github.com/openclaw/openclaw-enterprise/pull/8902)
verified Gateway export through the demo Collector and Tempo. The
implementation plan records Console and Tempo checks and the remaining
Red Hat Operator qualification.
