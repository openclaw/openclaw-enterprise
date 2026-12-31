---
created: "2026-11-16"
updated: "2026-12-16"
last_updated_session: "authoring-run/4bf6ab40-e9ff-4701-a5f7-bc966d230537"
---

# Agent HTTP chat flow

## Overview

A human or service submits `POST /agents/:agentId/chat`. OCC authenticates,
authorizes the stored Agent, pins its running revision, and relays one native
HTTP completion through the Compute-owned private route. The Gateway and
selected Harness own execution and history. This flow stops when the response
completes or the relay closes; a disconnect does not undo tool effects.

## Entry Points

- Source: `apps/controller/src/index.ts:perform`
- Source: `packages/occ/src/agent-queries.ts:resolveAgentChat`
- Source: `apps/controller/src/http/agent-chat.ts:relayAgentChat`
- Assumptions: selected IAM and Compute Drivers, an authenticated session or
  non-Agent service key, exact-Agent `interact`, and an enabled private runtime route.

## Flow

The diagram follows the current source. Live runtime qualification is separate.

```mermaid
graph TD
  A["<b>POST Agent chat</b><br/>Session or service key"] --> B["<b>OCC admission</b><br/>Authenticate and check CSRF"]
  B -->|access check unavailable| V
  B -->|audit on| R["Append API admission<br/>to PostgreSQL"]
  R -->|write fails| V
  R -->|saved| C
  B -->|audit off| C["<b>Controller</b><br/>Resolve stored ownership<br/>Check Agent interact"]
  C -->|access check unavailable| V
  C -->|denied| Z["Return 403 if visible<br/>or 404 otherwise"]
  C -->|allowed| D{"Compute capability?"}
  D -->|absent| U["Return 501"]
  D -->|present| E{"Running revision<br/>and matching owner?"}
  E -->|no| V["Return 503"]
  E -->|yes| Q{"Pending strands-box<br/>Harness model Source<br/>withdrawal?"}
  Q -->|yes| V
  Q -->|no| F["<b>Compute</b><br/>Resolve private endpoint"]
  F -->|unsupported| U
  F -->|disabled or unavailable| V
  F -->|available| G["<b>OCC relay</b><br/>Scope conversation<br/>Append chat admission"]
  G -->|write fails| V
  G -->|saved| H["<b>Private proxy</b><br/>Set chat-only authority"]
  H --> I["<b>Gateway and Harness</b><br/>Run turn and emit response"]
  I --> J["<b>OCC relay</b><br/>Forward response bytes<br/>Apply backpressure"]
  J --> K{"Relay active and body complete,<br/>with [DONE] if required?"}
  K -->|yes| P["Wait for pending periodic check"]
  P -->|passed or none pending| N["Recheck caller and revision"]
  P -->|failed| M
  N -->|current| L["Attempt result audit<br/>completed or failed"]
  L --> O["End caller response"]
  N -->|changed or unavailable| M
  K -->|no| M["Destroy caller response<br/>Abort upstream<br/>Attempt interrupted audit"]
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef process fill:#E9F4F1,stroke:#83A99E,color:#29443D,stroke-width:1px
  class D,E,K,Q gate
  class B,C,F,G,H,I,J,L,O,P,R process
```

## Execution Trace

### 1. Authenticate and check access

`apps/controller/src/index.ts:admit` and `resolveIdentity` use the existing
session/CSRF or service-key verifier and selected IAM Driver. With Control
Plane audit on, `requireRequestAuditAdmission` appends
`openclaw.api.request.admitted` to PostgreSQL before the handler runs.
The HTTP route has no Namespace input. `packages/occ/src/agent-queries.ts:resolveAgentChat` finds stored
ownership once per check, enforces a service key's Namespace scope and checks
`interact` on the exact Agent. The denial audit identifies that action and the
stored target. Neither `operate` nor `administer` grants this action. A visible
Agent without a matching grant returns `403`. Hidden, missing and out-of-scope
Agents return `404`.

### 2. Select the running revision and private route

`packages/occ/src/agent-queries.ts:resolveAgentChat` checks capability absence before
lifecycle availability, then checks the saved Compute owner. During replacement,
the worker [records `stopping`](../reference/agents/planned-replacement.md) before it stops the old Gateway. From that point,
OCC rejects new chat requests for that revision with `503` and interrupts existing
requests at the next check, even if `activeRevisionId` still names that revision.
The earlier `pre-stop` phase leaves chat available. For `strands-box`,
it returns `503` if withdrawal of the running revision's Harness model Source is
pending. Otherwise, it resolves the endpoint through Compute and returns the
selected revision with the result.

`apps/controller/src/drivers/compute/kubernetes/index.ts:getChatCompletionsEndpoint`
checks supported topology and authority, explicit opt-out and route availability
in that order. Compute records HTTP-default admission on new revisions; rendering
and endpoint resolution use that saved decision. A revision without it keeps its
existing settings until redeployment. `reconcileGatewayRoute` creates a revision-specific Service and HTTPRoute
for the exact completion POST. The Service selects only that revision. The route
rewrites the path and supplies `operator.sessions.write`. Existing Kubernetes
retirement removes both resources. Core code does not construct Kubernetes paths.

### 3. Forward one request

`apps/controller/src/http/agent-chat.ts:relayAgentChat` rejects native routing
headers, replaces the model target and hashes an explicit conversation label
with stable principal and Agent identities. It constructs upstream headers
without copying caller credentials. With audit on or off, the relay appends
`openclaw.agents.chat.admitted` with the submitted `messageCount` directly to
PostgreSQL through the State audit sink. If PostgreSQL cannot save a required
record, OCC returns `503` without forwarding. Otherwise, the relay sends the
HTTP request once.

### 4. Bound the relay and record the result

`apps/controller/src/http/agent-chat.ts:relayAgentChat` buffers non-streamed
replies up to 256 KiB before committing headers and streams SSE or larger
replies with backpressure while retaining up to the last 128 bytes. Every 25 seconds,
OCC reauthenticates the caller, checks `interact` and verifies the pinned revision. For
`stream: true` with Gateway HTTP 200, OCC requires a `data: [DONE]` line in
that suffix; a native stream error can also end with this marker. OCC rejects
Gateway redirects before forwarding any response bytes.

After the Gateway body completes cleanly, OCC rejects a missing required
`[DONE]` line. It then awaits any pending periodic check and its cleanup before
repeating those checks with a five-second deadline. Checks do not overlap, and
headers (for bounded non-streamed replies) or retained terminal bytes (for
committed streams and larger replies) stay withheld until the fresh check
succeeds. A check started before body completion cannot authorize delivery. If
the fresh check succeeds, OCC selects `completed` for HTTP 200 without a native
stream error, or `failed` otherwise, queues a best-effort result observation,
and delivers the withheld response or retained bytes. Audit delivery does not
delay or change the selected result.

Before result selection, a failed check, revision change, client disconnect,
deadline, or interrupted body aborts the relay, records one interruption
reason, emits a local `http.chat_interrupted` log, and increments
`occ_agent_chat_interruptions_total` before terminal audit persistence. Before
headers, OCC sends its canonical `502`/`504` error envelope before awaiting
chat terminal audit; after headers, it destroys the caller response and skips
`http.completed` / `occ_http_requests_total`. Cleanup clears timers and
disconnect listeners, aborts upstream, and—if OCC recorded chat admission—
attempts one interrupted audit with `executionOutcome: uncertain` and
`interruptionReason`. OCC clears the callback before calling it, so cleanup
cannot call it twice. The result identifies the principal, revision,
`messageCount`, and `completionIdHash` (when available) without message
content. The Agent audit reader confirms a matching runtime turn before adding
a turn ID. Independent delivery health reports failed or lost observations.

When OCC prepares an API response, `apps/controller/src/index.ts:requestAuditHooks`
appends `openclaw.api.request.result` if Control Plane audit is on.
If OCC cannot check access, the result carries reason code
`PERMISSION_CHECK_UNAVAILABLE`.
The hook does not run when the relay sends the Gateway response directly.

## Debugging and Verification

- `node --test tests/integration/agent-http-chat.test.ts` checks Fastify and IAM
  admission, bounded late-commit / tail-holdback framing, backpressure,
  final-check interruption and audit reasons, native SSE errors, truncation,
  and interruption telemetry against a loopback mock upstream;
  `tests/integration/postgres-http-chat-final-check.test.ts` verifies live
  PostgreSQL revocation and final-check timeout enforcement.
- Select `http-chat` in the [real QA matrix](../testing/ci/qa-advisory.md) for
  normal provisioning, real completions and selected Harness tool effects.
- Inspect request IDs, HTTP statuses and revision IDs in audit evidence. A `502`
  after successful resolution points to transport or interruption; `503` can
  precede any upstream request. A `503` `text/plain` body from the route's proxy
  is passed on unchanged: a graceful Gateway Pod deletion cut a non-stream
  request. Do not infer tool rollback from either status.

## Related docs

- [HTTP chat contract](../reference/agent-http-chat.md)
- [Operator procedure](../guides/agent-http-chat.md)
- [Native browser access](agent-native-admin.md)
- [Implementation plan](../../specs/plans/0040-agent-chat-completions.md)

## Manual Notes

## Changelog

- 2026-12-16 15:07: Trace Agent interact authorization and rechecks. (authoring-run/4bf6ab40-e9ff-4701-a5f7-bc966d230537 - 469fbe5cfeeb18a2da04515dc0710d992338d100)
- 2026-12-09 10:20: Buffer non-streamed replies up to 256 KiB before committing headers, unify 128-byte terminal holdback, and record pre-audit chat interruption telemetry. (authoring-run/b59c4237-a62f-46df-922d-c1829589c307 - 7eece63c20)
- 2026-12-08 23:44: Explain when chat ends during Gateway replacement.
- 2026-12-03 06:23: Trace the final access check, result audit and response delivery for streaming and non-streaming chat. (authoring-run/d1cee5eb-6ce2-4c47-b832-57016cf7ce63 - 98d95b9ed97ed6f2f5e432fdcff4b02f9f7d076e)
- 2026-12-02 21:00: Trace chat message count, completion ID hash, confirmed turn links, and direct PostgreSQL chat audit writes.
- 2026-11-25 05:19: Show when relay completion requires a fresh authorization check. (authoring-run/b2f57b81-40a4-41f7-bf02-599337389069 - ec84767917edc3358695b6d01c6e0fa4bec8c658)
- 2026-11-24 15:51: Distinguish JSON and SSE completion after reauthorization. (authoring-run/b555d174-e0cc-47b5-adf4-c60dc37e5995 - 7b0d04f59c01e53e3f19e1e744daee1e428e851c)

- 2026-11-18 05:48: Note that the route proxy's `503` reaches a non-stream caller when a Gateway Pod is deleted. (fix-interrupted-turns-1118 - 8cbb31a68)

- 2026-11-17 02:02: Await the periodic check, then require a fresh post-body delivery check. (authoring-run/28767d0f-55e0-4d91-abb6-1f25ff793a2a - d7c1c305e)

- 2026-11-17 01:37: Share one admission recheck and relay cleanup owner; use stored denial resources. (authoring-run/28767d0f-55e0-4d91-abb6-1f25ff793a2a - 8d3f95dd5)

- 2026-11-16 23:42: Recheck authority before terminal delivery after the real stop-during-stream regression. (authoring-run/e151ca6f-93f3-4976-bad1-585c8dde1264 - 9f342c940)

- 2026-11-16 19:13: Document the accompanying HTTP chat implementation; runtime proof remains pending (authoring-run/e151ca6f-93f3-4976-bad1-585c8dde1264 - 292afc4c5)
