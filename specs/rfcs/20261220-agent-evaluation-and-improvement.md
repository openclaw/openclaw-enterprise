---
status: Proposed
implementation_status: Not implemented
author: zanetworker
read: in-progress
---

# Proposal: Continuous evaluation and improvement of Agents in OpenClaw Enterprise

- **ID:** RFC-20261220-agent-evaluation-and-improvement
- **Created:** 2026-12-20
- **Last updated:** 2026-12-20
- **Related:** [Agent turn tracing](https://github.com/openclaw/openclaw-enterprise/pull/8902), [event ownership][events], [Agent automations][automations]

<a id="problem-and-decision"></a>

## Summary

Enable teams to improve a persistent Agent from its page in OpenClaw Enterprise (OCE). An operator should be able to investigate a failed turn, test a fix against past failures, and decide whether to deploy the candidate. The Agent should keep its existing access throughout the investigation.

The decision requested is to make the Agent page the entry point, leave evidence and evaluation with providers the Installation chooses, and start with **execution correlation and read-only evidence lookup**. Later steps describe what that first decision needs to support. They require separate review before OCE can send content, run evaluations, or change deployment behavior.

## Motivation

A support Agent closes a ticket without checking eligibility. During the same minute, another turn on the same revision checks eligibility and closes a different ticket correctly. By the time an operator investigates, a newer revision is serving traffic.

The [Agent page][details] links Installation administrators to a configured dashboard. Searching by Agent and revision narrows the search to both turns. Picking the nearest trace could convince the operator that the failed turn performed a check it skipped.

The distinction changes the fix. If a tool denied the check, investigate the policy and how the Agent handled the denial. If the Agent skipped the check, test a change to its instructions. If the trace is incomplete, the operator needs to know that before drawing either conclusion.

<a id="scope"></a>

## Goals

- Find evidence for the selected turn and the revision that ran, even after a retry or a deployment.
- Keep the same investigation workflow across providers. Let operators use their existing tools to inspect the details.
- Preserve enough context to compare a future candidate with a reproducible baseline, including changes to access.

## Non-goals

OCE would not store a second copy of traces, host a dataset editor, choose a scoring algorithm, or automatically deploy the highest-scoring candidate. An Installation could run Agents without configuring any of these providers.

<a id="design"></a>

## Proposal

### Start with the Agent, not a provider dashboard

On the Agent page, the operator selects the failed turn and opens **View evidence**. OCE shows the revision that ran and which attempts have matching evidence. The operator can open the matching traces in the configured provider. If OCE can establish only the revision, it labels the link as a revision search, not evidence for the selected turn.

Figure 1 shows the proposed workflow. The first release would stop at evidence lookup. The remaining steps show how the same turn could inform a deployment decision.

```mermaid
flowchart TB
  A[Select a failed turn] -.-> B[Inspect evidence for that turn]
  B -.-> C[Add an approved regression case]
  C -.-> D[Test baseline and candidate]
  D -.-> E{Reviewer decision}
  E -.->|Revise| F[Edit the candidate]
  F -.-> D
  E -.->|Approve| G[Deploy through existing controls]
  G -.-> H[Verify the deployed revision]
```

### Use cases that shape the design

**Prevent a repeat failure.** The operator adds a sanitized example of the premature closure to an approved suite. A candidate that leaves every ticket open fixes that example but fails eligible tickets. Show which cases changed in each direction so the reviewer can reject the fix even if the average score rises.

**Reduce cost without losing quality.** The owner tries a less expensive model. Compare total cost per correctly resolved ticket on the same cases, with the same access limits. Report incorrect closures separately. If no tickets were resolved correctly or the provider lacks cost data, report the ratio as unavailable.

**Optimize instructions through hill climbing.** An optional optimizer proposes a small change, tests it in isolation, and keeps it as the next starting point only if it improves the target metric and passes required checks. Stop when progress stalls or the budget runs out. Validate the selected candidate on cases the optimizer never saw. OCE shows the diff and results to a reviewer. The optimizer needs no deployment permission.

### Architecture

The OpenClaw Control Plane (OCC) owns authorization and the association between an Agent revision and its execution. Providers own their records, retention rules, and detailed views. Figure 2 separates the proposed read path from the telemetry export path under review. Dashed connections are proposed. Evaluation is independent of tracing.

```mermaid
flowchart TB
  subgraph OCE[OpenClaw Enterprise]
    A[Agent page] -.->|Selected turn or candidate| B[OCC authorization and lookup]
  end
  subgraph External[Installation-selected providers]
    T[Trace search and storage]
    V[Evaluation suites and scoring]
  end
  B -.->|Read evidence references| T
  G[Managed Gateway] -.->|OpenTelemetry through Collector| T
  B -.->|Later: submit approved test and read results| V
```

OpenTelemetry defines how to export telemetry. It does not give the Console a common way to search different backends. An Installation would register a trusted adapter for each supported capability. A trace adapter resolves evidence references. A future evaluation adapter submits an approved test and reads its status. A provider can implement either capability. The Console uses the same actions and result states regardless of the adapter.

### Example provider integrations

An Installation could use one provider for several capabilities or combine providers. These examples illustrate possible integrations, not current OCE support or commitments to build adapters.

| Capability                    | Example providers or tools              |
| ----------------------------- | --------------------------------------- |
| Trace storage and exploration | Grafana Tempo, Jaeger, MLflow, Langfuse |
| Evaluation and scoring        | MLflow, EvalHub, LangSmith              |
| Experiment tracking           | MLflow, Weights & Biases                |
| Agent optimization            | DSPy, GEPA-based optimizers             |

For the support Agent, one team could export traces to Tempo using OpenTelemetry, run the ticket suite through EvalHub, and track candidate results in MLflow. Another team could use LangSmith for both tracing and evaluation. In either setup, the operator would start on the Agent page, inspect the failed turn, and compare the same ticket outcomes. Only the destination for detailed evidence would differ.

OCE would reuse standards such as OpenTelemetry for export and define narrow adapter contracts for operations the standard does not cover, such as resolving a turn to authorized trace links. Evaluation providers could manage experiment tracking and optimization behind their own interfaces without requiring separate OCE adapters for those tools.

### How the control plane correlates a turn

Reuse the [event context][events] vocabulary. The [Gateway audit client][client] already checks whether a message belongs to the requested turn. That check does not establish that a trace belongs to it. The proposed lookup needs a verified binding on both sides.

1. **Identify the execution.** Derive Installation, Namespace, Agent, and revision from authenticated workload context. Bind the Gateway-confirmed session and turn to that scope. Never use the Agent's current revision or a caller-supplied telemetry label as authority.
2. **Distinguish retries.** Keep the operation reference across retries. A new execution attempt gets a new attempt reference. Redelivery of an existing event keeps its reference. Preserve the actual turn and revision of each attempt, even if a retry starts another turn.
3. **Associate the traces.** At trusted ingestion, verify the sending workload and match a turn reference from trusted Gateway instrumentation to the execution record. Without a verified turn, offer revision search only. Attribute a trace to an attempt only if a trusted attempt reference matches within that turn or the execution record verifies a one-to-one mapping between the scoped turn and the attempt. Index the verified association in the provider and preserve native trace identifiers. One attempt may produce several traces or none.
4. **Resolve on demand.** OCC authorizes the viewer against the recorded scope, then asks the adapter for references for that execution. The provider enforces the viewer's access. An identifier is never a credential.

For example, attempt A timed out and retry B completed in the same turn. Only B was sampled. If the trace carries a verified reference to B, show it beside B and mark A's evidence unavailable. If it identifies only the turn, show the authorized trace at the turn level, mark attempt attribution as ambiguous, and omit links beside both attempts.

Figure 3 shows the proposed lookup after execution. The provider can be offline without blocking the Agent.

```mermaid
sequenceDiagram
  actor User as Operator
  participant UI as Agent page
  participant OCC as Control plane
  participant P as Evidence provider
  User->>UI: View evidence for a turn
  UI->>OCC: Send execution reference
  OCC->>OCC: Check access and resolve original scope
  alt Access denied
    OCC-->>UI: Refuse without revealing matches
  else No verified turn binding
    OCC-->>UI: No exact lookup available
  else Authorized and bound
    OCC->>P: Resolve scoped attempts for this viewer
    P->>P: Check viewer access
    alt Verified attempt
      P-->>OCC: References by attempt and known gaps
      OCC-->>UI: Show authorized links and coverage
    else Verified turn but ambiguous attempt
      P-->>OCC: Authorized turn evidence only
      OCC-->>UI: Show turn link and flag ambiguous attempt
    else Missing, ambiguous turn, denied, or offline
      OCC-->>UI: Show safe status without trace links
    end
  end
```

### How a later comparison would work

Freeze the baseline and candidate before testing. Record a digest of each effective configuration, including the relevant access policy versions. Pin the suite, scorer, and runtime conditions. Use simulated ticket writes in an isolated environment. Never replay a production action to measure whether a fix works.

Show changed outcomes next to the instructions, model, tools, and permissions that changed. Flag uncontrolled differences in the test conditions. If a reviewer edits the candidate, keep the old result attached to the tested digest. Do not label the edited draft as tested. After deployment, compare the effective revision with the reviewed digest before attributing the result to it.

## Interface changes

### APIs

Add a read-only operation on an Agent execution. The Console supplies an opaque execution reference, not a provider query, endpoint, or arbitrary trace identifier. OCC resolves it within the authorized scope. The proposed adapter operation is `resolveEvidence(scope, execution, viewer)`. Its result reports coverage and scopes each authorized link to the verified turn or attempt. It excludes prompts, tool payloads, and credentials.

Distinguish no match, partial coverage, ambiguous attribution, and provider failure. A timeout allows retry. A missing trace says nothing about whether a tool ran. Return only links to configured destinations that require provider authorization when opened. If the provider cannot enforce viewer access, disable exact lookup for that integration.

### IAM

Require permission to read the original execution and its revision as well as provider authorization. Recheck access on each request. Preserve the existing administrator restriction on dashboard links. Viewing evidence gives no permission to export content, edit an Agent, or deploy a revision. The Agent never receives the operator's provider credentials.

### Database entities

No changes to provider storage in OCE. Reuse scoped execution records where available. If a durable binding is missing, the implementation plan must specify the minimal reference record, uniqueness rules, and cleanup with its owning execution before enabling lookup. Once that record expires, return no exact match. Provider retention stays independent.

### Driver contracts

No changes. If a runtime needs a new Driver field to establish attribution, review that contract separately before enabling exact lookup for that runtime.

## Simplifications

Start with a link to evidence rather than an embedded trace viewer. This removes manual searches for the right turn without introducing a query language, a common span schema, or an optimization service. No infrastructure simplifications are assumed.

## Acceptance Criteria

The first milestone covers correlation and lookup. Verify it through the Agent page and the configured provider, not through a mocked Console alone.

- **AC-1: Correct turn.** Run overlapping turns on one revision, then deploy another. Open each original turn and check that its links resolve only to its own evidence on the original revision.
- **AC-2: Retry and redelivery.** Retry within one turn and sample only the retry. With only a verified turn reference, expect ambiguous attempt attribution and a turn link but no attempt links. With a trusted retry reference, verify that only the retry gets the trace. Verify that multiple traces group under their verified attempt and that redelivering an event creates no duplicate attempt.
- **AC-3: Access boundaries.** Substitute a reference from another Namespace, submit a conflicting telemetry label, and revoke provider access after lookup. Verify that none exposes protected evidence, including through a previously returned link.
- **AC-4: Incomplete evidence.** Disable sampling, remove a binding, and interrupt the provider separately. Verify that turns continue, the Console offers no guessed match, and lookup can recover after an outage.
- **AC-5: Optional integration.** With no adapter configured, verify that the Agent remains usable and the existing dashboard retains its access rules.

## Delivery and verification

These are proposed milestones, not implementation results. The next step is an implementation plan for the first milestone. No runtime qualification has been performed for this proposal.

1. **Investigate a turn.** Verify which identifiers the tracing path supplies. Close any attribution gap before enabling read-only lookup. Qualify against AC-1 through AC-5.
2. **Establish a baseline.** Run an approved suite against a pinned revision without requiring trace export. Review content transfer separately before accepting production examples.
3. **Draft a change.** Link a candidate to a failing case and show its access diff without changing the running Agent.
4. **Compare revisions.** Run both configurations under comparable conditions and identify regressions and stale results.
5. **Verify the deployment.** Match the deployed revision to the reviewed candidate and rerun the suite in isolation. Leave rollback to an authorized operator.
6. **Support iterative optimization.** Let an external optimizer propose candidates through the same review path if manual comparisons demonstrate the need. Keep validation cases separate from search cases.

## Rationale and alternatives

**Keep dashboard search alone.** This is sufficient for broad performance investigations. It cannot disambiguate concurrent turns using only Agent and revision.

**Use a trace identifier as the execution identifier.** This makes a direct link easy but loses unsampled work and cannot represent several traces for one attempt. Keeping the execution reference independent preserves those distinctions.

**Build evaluation into OCE.** Owning the scorer would make one workflow easier to ship but require teams to move their suites or maintain two versions. A provider extension keeps those suites where teams already manage them.

## Unresolved questions

- Can Gateway and observability maintainers verify a common turn reference across supported runtimes without a Driver change? Until then, limit each runtime to the level of attribution it can prove.
- Which existing permission should the authorization maintainers require for execution metadata? Until decided, do not widen access beyond the existing administrative boundary.

## References

[Prometheus metrics](https://github.com/openclaw/openclaw-enterprise/blob/e07bfd3186af55375a5108db8f47b097772b1d12/specs/rfcs/0004-occ-prometheus-metrics.md) is accepted. [Production observability](https://github.com/openclaw/openclaw-enterprise/blob/e07bfd3186af55375a5108db8f47b097772b1d12/specs/rfcs/0012-production-observability.md) records implementation but no acceptance decision. [Turn tracing](https://github.com/openclaw/openclaw-enterprise/pull/8902) proposes opt-in sampled export with Agent and revision identity. This proposal builds on that path without assuming it proves exact turn attribution.

The accepted [Agent automations][automations] proposal separates Agent authorization from execution by an underlying service. The [event contract][events] is proposed and partially implemented. [Resolved Agent configuration](https://github.com/openclaw/openclaw-enterprise/blob/e07bfd3186af55375a5108db8f47b097772b1d12/specs/rfcs/20261219-resolved-agent-configuration.md) is a proposal, not a prerequisite for read-only lookup.

[details]: https://github.com/openclaw/openclaw-enterprise/blob/e07bfd3186af55375a5108db8f47b097772b1d12/docs/guides/console/agent-details.md#L20-L24
[client]: https://github.com/openclaw/openclaw-enterprise/blob/e07bfd3186af55375a5108db8f47b097772b1d12/apps/controller/src/gateway/audit-message-client.ts#L99-L145
[events]: https://github.com/openclaw/openclaw-enterprise/blob/e07bfd3186af55375a5108db8f47b097772b1d12/specs/rfcs/0039-event-contract-ownership/event-fields.md#L48-L61
[automations]: https://github.com/openclaw/openclaw-enterprise/blob/e07bfd3186af55375a5108db8f47b097772b1d12/specs/rfcs/20261121-agent-automations.md
