---
status: Proposed
implementation_status: Not implemented
author: cooktheryan
---

# Proposal: HolmesGPT as a dedicated Harness

- **ID:** RFC-20261218-holmesgpt-harness
- **Created:** 2026-12-18
- **Last updated:** 2026-12-18
- **RFC PR:** [#8923](https://github.com/openclaw/openclaw-enterprise/pull/8923)
- **Implementation plan:** [Checkpointed work package](../plans/20261218-holmesgpt-harness/index.md)

## Summary

Add `holmesgpt` to the existing Harness selection. OpenClaw Enterprise (OCE)
keeps its Agent, Configuration, Agent revision, and deployment lifecycle.
An OCE-owned OpenClaw Harness SDK plugin connects the gateway to an unmodified
HolmesGPT server in a separate workload. OpenClaw Control Plane (OCC) owns
admission and infrastructure; the gateway owns browser access and conversations;
HolmesGPT owns inference and diagnostic tools.

This is a proposal. HolmesGPT is not supported by the current resolver.
The approved implementation package does not establish RFC acceptance or runtime
qualification. Submit this RFC for human review before changing Driver contracts.

## Motivation

An operator needs to investigate a failing workload, see diagnostic tool activity,
and ask follow-up questions through **Open chat**. The existing
[Harness contract](../../docs/reference/harness-execution.md) has no HolmesGPT
selection. The Console's `agent-harness` selector in
[Agent creation](../../apps/controller/src/console/agents/create.mts) lists Codex
and OpenClaw. Keep Codex as the default.

## Goals

1. Deploy HolmesGPT through the regular Agent workflow with OpenAI API-key
   authentication, Dedicated execution, and a selected Credential Source.
2. Qualify development deployment against one diagnostic Kubernetes namespace
   on the existing AWS demo cluster.
3. After development qualification, qualify OpenShell execution with both model
   and Kubernetes credentials held outside the HolmesGPT workload.

## Non-goals

External clusters, remediation, background investigations, other model providers,
and arbitrary HolmesGPT integrations are outside v1. No Harness Driver, new
HolmesGPT resource, dependency fork, or upstream patch is proposed.

## Proposal

### Selection, admission, and lifecycle

Select `holmesgpt` through the existing Configuration model policy's
`agentRuntime.id`, with `executionMode: dedicated`. The existing resolver returns
an approved, versioned Harness descriptor. Compute validates nonsecret settings
and produces the configuration saved in `AgentRevision.harness`. The worker
uses that snapshot for startup and replacement; it rechecks mutable Source
availability and authorization before releasing credentials.

The proposed settings identify the diagnostic namespace and Kubernetes Credential
Source. Exact field names and Source-binding representation must be recorded in
[task 00](../plans/20261218-holmesgpt-harness/00-contracts-and-rfc.md) before C0
closes. Reuse existing credential bindings when their semantics cover this use.
Do not embed Kubernetes tokens, kubeconfig credentials, or model keys in settings.

Admit OpenAI API-key authentication only. Refuse OAuth, Codex PATs,
ServiceAccount login modes, Embedded execution, unsupported toolsets, and any
placement whose selected Drivers cannot enforce the request. Apply the same
rules to API requests and Console submissions. Require explicit development-mode
consent while Agent code can read either usable credential. Never silently fall
back to another Harness, credential, namespace, or execution mode.

Compute owns workload identity, private authenticated gateway-to-HolmesGPT
transport, startup, readiness, stop, replacement, and cleanup. A Sandbox owns
Harness containment when selected. Keep implementation-specific behavior in its
Driver; OCC composes supported capabilities. A transport health check alone does
not establish working model inference or authorized Kubernetes access.

### Chat and history

The plugin uses the published SDK at OCE's pinned OpenClaw commit. It forwards
prepared turns to HolmesGPT's POST /api/chat and asks for stream=true. The
request carries ask, the gateway-owned conversation_history, the selected
model, a stable conversation_id, and only the admitted diagnostic settings.
HolmesGPT 0.49.0 accepts X-API-Key or Bearer authentication when
HOLMES_API_KEY is configured. Use the admitted private TLS endpoint; never
accept a destination from turn content.

HolmesGPT returns Server-Sent Events. Its formatter emits ai_message with
data.content for answer content; start_tool_calling with data.id and
data.tool_name; tool_calling_result with data.tool_call_id, data.tool_name,
data.role, and data.result; and ai_answer_end with final data.analysis,
data.conversation_history, and metadata. It can also emit error,
approval_required, token_count, conversation_history_compaction_start, and
conversation_history_compacted. The adapter validates JSON and required fields,
correlates each result to a started tool by ID, surfaces tool activity, and maps
one successful terminal event. V1 rejects approval events because it has no
approval flow. Server error events and EOF before ai_answer_end fail the turn;
partial text does not imply success. Do not expose reasoning or credentials in
browser events.

The SDK AgentHarnessV2.runAttempt receives prepared prompt, model, tools, and
the SDK attempt callbacks. The gateway OpenClaw transcript remains the session
compatibility layer. HolmesGPT accepts conversation_history on a later request
and returns updated history on ai_answer_end. Store history only through the
supported gateway session persistence. Never use HolmesGPT's conversation_id
as an OCE session identity or trust it to enforce tenant scope.

The pinned SDK supplies native run cancellation. HolmesGPT implements /api/chat
with a synchronous generator wrapped by FastAPI StreamingResponse; its finally
block cleans up the stream's trace and storage. Source inspection does not prove
that disconnect cancels in-flight model or tool work. C1 therefore requires a
live disconnect test. If disconnect cannot stop the work, do not claim
cancellation support or add an upstream patch without human approval.
The gateway's supported persistence interfaces retain completed conversations,
including the tool context needed for a follow-up after browser reload or runtime
replacement. Interrupted turns remain visibly interrupted and do not replay
automatically. Preserve Agent and session isolation. If the pinned SDK cannot
persist the required history, or HolmesGPT cannot meet cancellation requirements,
record the upstream limitation and stop affected implementation. Upstream work
requires human approval; do not add a patch or private persistence substitute.

### Diagnostic authority

An operator provisions a Kubernetes identity with a RoleBinding restricted to
one diagnostic namespace. The OCE namespace setting narrows requests; it never
grants Kubernetes authority. V1 permits reads of Pods, Pod logs, events, and
workload status required by the qualified Kubernetes toolsets. Task 03 must freeze
the exact API groups, resources, subresources, and verbs from actual requests.
Deny Secrets, Pod exec and attach, mutations, and reads outside that namespace.
Avoid cluster-wide discovery permissions as a workaround for a toolset.

Disable unrelated toolsets and credential-discovery fallbacks. Disable automatic
service-account token mounting on the Harness Pod. Explicitly stage the selected
restricted Kubernetes credential in phase one. Neither the controller's identity
nor the gateway's identity can substitute for it. Treat diagnostic output as
untrusted content; neither model instructions nor a tool description enforces
Kubernetes authorization.

### Managed credentials

After C2, TokenService retains custody of both Sources. Credential Proxy injects
credentials only into independently authorized requests to each exact destination.
OpenShell enforces containment. HolmesGPT receives placeholders and trusted CA
material. OpenAI authority must not authorize Kubernetes requests or vice versa.

The managed design must verify TLS for the real destinations, restrict Kubernetes
methods and paths to the approved namespace, reject redirects that escape grants,
and prevent direct credential discovery or direct network bypass. Disable
in-cluster and default-kubeconfig fallbacks. Withdraw either Source under existing
lifecycle semantics, including retirement when required, and prove recovery before
calling this managed deployment supported. C3 remains incomplete if the unmodified
clients or selected Drivers cannot enforce this boundary.

## Interface changes

### APIs

Extend existing Configuration and Agent admission with the Harness choice and
validated diagnostic settings. Reuse existing model and Source selectors,
Agent deployment operations, revision reads, and browser chat. No separate
HolmesGPT endpoint or caller-selected Installation identity is proposed.
[API schemas](../../packages/contracts/src/api/common.ts) and generated OpenAPI
must describe the implemented settings before the capability ships.

### IAM

Reuse exact Agent, Configuration, and Credential Source permissions. Authorize
the deployer and the Agent independently for each Source. Kubernetes RBAC is
operator-owned and separate from OCC IAM. No new IAM action is proposed.

### Database entities

No new entity is proposed. Retain nonsecret Harness configuration in the existing
revision snapshot. If existing persistence cannot enforce the required binding
invariants, revise this RFC before implementation rather than storing opaque
credential values or silently accepting unsupported state.

### Driver contracts

Compute must admit and run the new dedicated Harness and report its lifecycle.
Source delivery must support an independently authorized Kubernetes credential
in addition to model authentication. Sandbox and Credential Proxy must explicitly
admit the new runtime and both request policies for managed execution. These are
required-behavior changes even where existing signatures suffice. Compare
requests across selected implementations and refuse unsupported combinations.
Task 00 records exact contract deltas; tasks 06–07 submit any additional managed
contract changes before coding them. Keep curated public exports at package
`index.ts` boundaries.

## Simplifications

Reuse Agent revisions, gateway sessions, Sources, and existing Drivers. A direct
Console-to-HolmesGPT UI would need a second authentication, history, and lifecycle
path. A model-provider-only adapter would not represent HolmesGPT's investigation
tools and turn lifecycle. Keeping current behavior avoids integration cost but
cannot satisfy the requested investigation workflow.

## Acceptance Criteria

- **AC-1 — Admission:** The existing OpenAI Harness dropdown offers HolmesGPT;
  Dedicated mode and API-key restrictions hold through direct API calls too.
  Codex remains the default and existing Harness workflows pass.
- **AC-2 — Runtime:** A real gateway invokes the pinned real HolmesGPT server.
  Streaming, correlated tool events, follow-up history, reload, replacement,
  cancellation, invalid authentication, malformed data, and truncated streams
  produce the documented outcomes. Protocol fixtures alone are insufficient.
- **AC-3 — Development:** On the existing AWS Installation, normal Console
  deployment and trusted-HTTPS chat diagnose real faulty workloads and answer a
  follow-up. Actual Kubernetes requests prove allowed reads and every required
  denial. Lifecycle failures, stop, and interrupted replacement are exercised.
- **AC-4 — Managed:** Repeat inside OpenShell. Neither usable credential occurs
  in workload environment, readable configuration or files, or exposed outputs.
  Verify permitted requests, denied destinations, independent withdrawal, and
  recovery. Keep development-mode admission until this boundary qualifies.
- **AC-5 — Evidence:** Register real Agent workflow integration in CI. Update
  owning reference, guide, and source-backed flows with implementation. Provide
  final screenshots and an interaction video outside the checkout, with native
  GitHub attachments when a PR exists. State proof limits and tested revisions.

## Delivery and verification

The [plan](../plans/20261218-holmesgpt-harness/index.md) owns execution and results:
C0 submits this proposal and freezes contracts; C1 integrates adapter and runtime;
C2 qualifies the development experience; C3 qualifies managed execution.
None of these runtime milestones has passed. Current references remain unchanged
until implementation supports the corresponding behavior.

## Unresolved questions

Task 00 must verify the pinned SDK's history interfaces and the actual HolmesGPT
stream and cancellation protocol. Task 02 must verify image provenance and
immutable digests. Task 06 must establish protected OpenAI and Kubernetes delivery
with the unmodified clients. Missing upstream capability blocks affected work
and requires human approval before upstream changes.

## References

- [Harness topology flow](../../docs/flows/harness-execution-topology.md)
- [HTTP chat flow](../../docs/flows/agent-http-chat.md)
- [Credential Proxy contract](../../docs/reference/drivers/credential-proxy.md)
- [OpenClaw SDK at the selected commit](https://github.com/openclaw/openclaw/blob/bdc11ab2ebbeea4013b458ac6cdb1190ffc416ca/docs/plugins/sdk-agent-harness.md)
- [HolmesGPT server at the qualification commit](https://github.com/HolmesGPT/holmesgpt/blob/9b3654e2c05f10637bf9bb7cee6883762ed59b8d/server.py)
