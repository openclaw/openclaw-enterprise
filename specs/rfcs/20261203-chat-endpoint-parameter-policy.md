---
status: Proposed
implementation_status: Not implemented
author: sjug
---

# Proposal: Driver-owned HTTP chat endpoint parameter policy

- **ID:** RFC-20261203-chat-endpoint-parameter-policy
- **Created:** 2026-12-03
- **Last updated:** 2026-12-05
- **RFC PR:** [#8139](https://github.com/openclaw/openclaw-enterprise/pull/8139)
- **Related:** [#8021](https://github.com/openclaw/openclaw-enterprise/issues/8021) · [#8024](https://github.com/openclaw/openclaw-enterprise/pull/8024) · [RFC-0040](0040-agent-chat-completions.md) · [Compute Driver Reference](../../docs/reference/drivers/compute.md) · [HTTP Chat Reference](../../docs/reference/agent-http-chat.md) · [Upgrade Dispositions](../../docs/guides/deploy/upgrade-dispositions.md)

## Summary

Extend `AgentChatCompletionsEndpoint` in `@openclaw-enterprise/contracts` with an optional, declarative `parameterPolicy` field so the runtime-owning `ComputeDriver` declares which top-level OpenAI Chat Completions request parameters a resolved revision cannot apply, along with any explicit empty-array omission rules. The shared HTTP chat relay (`apps/controller/src/http/agent-chat.ts`) consumes `endpoint.parameterPolicy` generically—returning a canonical `400 INVALID_REQUEST` (with `ErrorDetail.code: "INVALID_VALUE"`) after authorization and before Gateway key lookup, chat admission audit, or upstream forwarding—without hardcoding Harness IDs, execution modes, or runtime-specific parameter quirks in core HTTP code.

## Motivation

Today, `AgentChatCompletionsEndpoint` (`packages/contracts/src/drivers/compute/index.ts`) exposes only `{ readonly url: string; readonly model: string }`.

On Kubernetes Compute, Dedicated Codex revisions run against a pinned OpenClaw Gateway (`deploy/runtime/openclaw-source.json`) combined with Kubernetes Compute's intentional fail-closed provider transport (`models.providers.codex` pinned to `http://127.0.0.1:9` in `runtime-entrypoints.ts`). When an HTTP caller sends any of nine OpenAI Chat Completions parameters (`max_tokens`, `max_completion_tokens`, `temperature`, `top_p`, `response_format`, `frequency_penalty`, `presence_penalty`, `seed`, `stop`) with a non-nullish value (excluding empty `stop: []`), the pinned OpenClaw parser populates per-request `streamParams`, sets `requestTransportOverrides = "present"`, disqualifies the Codex Harness, and falls back to the Gateway-local runtime. That fallback retries against the unreachable `127.0.0.1:9` endpoint for ~78 seconds before failing with a misleading `HTTP 408` ([#8021](https://github.com/openclaw/openclaw-enterprise/issues/8021)).

Failing fast with `HTTP 400 INVALID_REQUEST` before forwarding prevents the 78-second stall and gives callers an actionable JSON-pointer error. However, this restriction is a property of the revision's provisioned Gateway runtime and Kubernetes Compute's fail-closed transport—not of the shared HTTP relay. Putting Harness ID, execution-mode, or `stop: []` checks inside `apps/controller/src/http/agent-chat.ts` violates the Core/Driver ownership boundary and prevents a Compute Driver from declaring, narrowing, or retiring runtime parameter restrictions per revision as Gateway images evolve.

## Goals

- **G-1:** Keep runtime-specific Chat Completions parameter restrictions—and any empty-array omission exceptions—owned strictly by the `ComputeDriver` that provisions the revision (`getChatCompletionsEndpoint`).
- **G-2:** Keep `apps/controller/src/http/agent-chat.ts` Harness-agnostic: it validates declared unsupported parameters generically and maps violations to canonical `400 INVALID_REQUEST` responses using the existing `ErrorDetail` schema.
- **G-3:** Preserve exact ordering and concealment invariants: validation runs only after authentication, exact-Agent lookup, `operate` authorization, and endpoint resolution (`status: "available"`), and strictly before Gateway API key lookup, `openclaw.agents.chat.admitted` audit, or upstream forwarding.
- **G-4:** Remain 100% backward-compatible with existing Compute Drivers (Docker, SSH, and custom implementations) and require zero database migrations or OpenAPI schema breaking changes.
- **G-5:** Select and retire the Dedicated Codex restriction safely across mixed-image fleets as Gateway images are upgraded revision by revision.

## Non-goals

- Changing the wire format or OpenAPI `ErrorDetail` enum of `POST /agents/:agentId/chat`.
- Teaching the shared HTTP relay about provider-specific parameter ranges, token limits, or model capabilities.
- Modifying OpenClaw's upstream `streamParams` parser or changing Kubernetes Compute's fail-closed `127.0.0.1:9` Codex transport fallback.
- Adding request validation for `unavailable`, `disabled`, or `unsupported` endpoints (those continue returning `503`/`501` unchanged).

## Proposal

### 1. Contract extension (`packages/contracts/src/drivers/compute/index.ts`)

Add an optional, declarative `parameterPolicy` field to `AgentChatCompletionsEndpoint`:

```ts
export interface AgentChatCompletionsParameterPolicy {
  /**
   * Top-level OpenAI Chat Completions request body fields that this resolved
   * endpoint does not apply and must reject before forwarding.
   * Each entry must be a distinct lower-snake-case top-level JSON field name
   * (`/^[a-z][a-z0-9_]{0,63}$/`).
   */
  readonly unsupportedParameters?: readonly string[];
  /**
   * Optional subset of `unsupportedParameters` for which an empty array (`[]`)
   * is treated as omitted by the shared relay (for example, `"stop"` on the
   * pinned OpenClaw parser, which treats `stop: []` as absent).
   * Any parameter listed in `unsupportedParameters` and omitted here rejects
   * `[]` as present. Each entry must match `/^[a-z][a-z0-9_]{0,63}$/`.
   */
  readonly omitEmptyArrayParameters?: readonly string[];
}

export interface AgentChatCompletionsEndpoint {
  readonly url: string;
  readonly model: string;
  /**
   * Optional request-body parameter restrictions owned by the runtime-provisioning
   * Compute Driver for this resolved revision. Omitting this field declares no
   * Driver-specific restrictions beyond the shared HTTP chat schema.
   */
  readonly parameterPolicy?: AgentChatCompletionsParameterPolicy;
}
```

### 2. Driver ownership & revision Gateway-image selection (`ComputeDriver.getChatCompletionsEndpoint`)

- `KubernetesComputeDriver.getChatCompletionsEndpoint(revision)` derives `parameterPolicy` when returning `{ status: "available", url, model, ... }` from both the revision's Harness identity (`revision.harness.id === "codex" && revision.harness.mode === "dedicated"`) **and** the revision's resolved Gateway image via `decodeReplacementRuntime(revision.compute.runtimeInputs)`: use `saved.gateway` when saved runtime inputs are present, fall back to the configured `options.images.gateway` only for legacy revisions without saved inputs (`undefined`), and treat malformed or unknown-version snapshots (`null`) as an unqualified image (`undefined`) so restrictions are never silently dropped (see `apps/controller/src/drivers/compute/kubernetes/index.ts`, `replacement-runtime.ts`, and [Upgrade Dispositions](../../docs/guides/deploy/upgrade-dispositions.md)).
- For Dedicated Codex revisions whose resolved Gateway image is not explicitly qualified as supporting (or natively fast-failing) per-request `streamParams`, Kubernetes Compute returns:
  ```ts
  parameterPolicy: {
    unsupportedParameters: [
      "max_tokens",
      "max_completion_tokens",
      "temperature",
      "top_p",
      "response_format",
      "frequency_penalty",
      "presence_penalty",
      "seed",
      "stop",
    ],
    omitEmptyArrayParameters: ["stop"],
  }
  ```
- **Mixed-fleet behavior and old-to-new revision cutover:** Because restarting the API and worker alone creates no new Agent revisions ([Upgrade Dispositions](../../docs/guides/deploy/upgrade-dispositions.md)), a controller upgrade can serve existing Dedicated Codex revisions pinned to an older saved Gateway image alongside newly deployed revisions running a newer Gateway image:
  - When a future OCE release qualifies a fixed OpenClaw Gateway image digest (or narrower parameter set), Kubernetes Compute matches the revision's resolved Gateway image against its Driver-owned image qualification table.
  - Existing revisions still running an older saved Gateway image retain the 9-parameter `parameterPolicy` so they never regress into the 78-second timeout path; newly deployed revisions on the qualified fixed Gateway image automatically narrow or omit `parameterPolicy` upon revision cutover.
  - **Unqualified or custom-mirrored Gateway images:** Revisions running an unrecognized digest or custom-built/mirrored Gateway image conservatively retain the Dedicated Codex `parameterPolicy` by default (preventing silent fallback stalls on private mirrors of the pinned runtime) unless a future Driver-level configuration explicitly qualifies that image.
  - **Retirement condition:** Operators and maintainers can retire the default Dedicated Codex restriction in Kubernetes Compute once the oldest supported Gateway runtime across OCE's supported upgrade window applies or natively rejects these parameters without triggering `127.0.0.1:9` fallback retries.
- Embedded OpenClaw, Dedicated OpenClaw, Docker Compute, SSH Compute, and custom Compute Drivers omit `parameterPolicy`, preserving full passthrough behavior with zero changes.

### 3. Generic enforcement in the shared HTTP chat relay

In `apps/controller/src/http/agent-chat.ts` (`relayAgentChat`), after `resolveAgentChat` returns `{ status: "available" }`, `revision !== undefined`, and endpoint URL validation passes, and strictly before `options.gatewayApiKey()`, `audit("admitted")`, or opening an upstream connection:

1. Read `endpoint.parameterPolicy`. If `undefined`, proceed with zero overhead.
2. **Validate the Driver declaration fail-closed:** Verify `endpoint.parameterPolicy` is a plain object containing only known keys (`unsupportedParameters`, `omitEmptyArrayParameters`), verify both fields (when present) are arrays of strings matching `/^[a-z][a-z0-9_]{0,63}$/`, and verify every entry in `omitEmptyArrayParameters` is also declared in `unsupportedParameters`. If validation fails, **fail closed with `503 DEPENDENCY_UNAVAILABLE`** (`dependencyUnavailable()` in `apps/controller/src/http/errors.ts`), logging a bounded internal diagnostic without leaking arbitrary Driver strings to the caller. Failing closed ensures a broken Driver declaration can neither emit invalid JSON pointers nor silently bypass parameter restrictions. If `unsupportedParameters` is absent or empty after validation, proceed.
3. Deduplicate `unsupportedParameters` while preserving the Driver's declared order, and build the `omitEmptyArraySet` from `omitEmptyArrayParameters ?? []`.
4. Inspect own top-level properties of `request.body` in the Driver's declared order:
   - Treat `undefined` and `null` values as omitted (matching OpenClaw's nullish omission).
   - If the parameter name is in `omitEmptyArraySet`, treat an empty array (`Array.isArray(value) && value.length === 0`) as omitted; otherwise reject `[]` as present.
   - Treat all other present values—including falsy scalars such as `0`, `false`, and `""`—as present.
5. If one or more declared unsupported parameters are present, throw a canonical `400 INVALID_REQUEST` via `failure(400, "INVALID_REQUEST", ..., details)` with distinct `details` entries in the Driver's declared order, **capped at 32 entries** (matching `ErrorResponse.error.details` `maxItems: 32` in `packages/contracts/src/api/common.ts`):
   - `path`: `"/" + name`
   - `code`: `"INVALID_VALUE"` (reusing the existing canonical `ErrorDetail.code` literal in `packages/contracts/src/api/common.ts` with zero OpenAPI/schema change)
   - `message`: a bounded, caller-actionable message naming the unsupported parameter and noting that it is not supported for this Agent's runtime endpoint.

### 4. Security, concealment, and audit invariants

- **Authorization and concealment precede policy checks:** Unauthenticated callers (`401`), callers lacking `operate` permission on the exact Agent (`403`), and callers probing an Agent in a concealed Namespace (`404`) fail before `resolveAgentChat` yields an `available` endpoint. Parameter policy never discloses an Agent's existence or Harness mode to unauthorized callers.
- **Availability precedes policy checks:** Stopped, deleting, unready, or unsupported Agents still return `503`/`501` before any parameter check runs.
- **No secret read or turn admission on refusal:** Because rejection precedes `gatewayApiKey()` and `audit("admitted")`, refused requests never read the Gateway API key, never write `openclaw.agents.chat.admitted`/`failed`/`interrupted` rows, and never contact the Gateway or Codex sandbox.
- **Control Plane request audit preserved:** When `OCC_CONTROL_PLANE_AUDIT_ENABLED=true`, the normal `400` response flows through `requestAuditHooks`, writing `openclaw.api.request.result` with `outcome: "failure"` as with any other `400 INVALID_REQUEST`.

## Alternatives considered

1. **Hardcode `harness.id === "codex" && harness.mode === "dedicated"` (and `stop: []`) in `apps/controller/src/http/agent-chat.ts`:**
   - _Rejected._ This was the initial implementation in PR [#8024](https://github.com/openclaw/openclaw-enterprise/pull/8024). It violates Core/Driver ownership by embedding Kubernetes Compute + pinned OpenClaw transport behavior in the shared HTTP core and prevents a Driver from owning, versioning, or retiring the policy per Gateway image.
2. **Add a new `UNSUPPORTED_PARAMETER` literal to `ErrorDetail.code`:**
   - _Rejected._ Expanding the public `ErrorDetail.code` union in `packages/contracts/src/api/common.ts` requires a public contract/OpenAPI schema change for all API clients. Reusing canonical `"INVALID_VALUE"` with JSON pointer `path: "/<name>"` and an explicit `message` stays 100% within the existing `ErrorDetail` contract and `failure()` helper.
3. **Add an imperative `validateChatRequest?(revision, body)` callback to `ComputeDriver`:**
   - _Rejected._ Imperative callbacks are harder to serialize/inspect in tests and conformance harnesses, invite Drivers to return inconsistent HTTP error shapes or leak internal details into caller responses, and duplicate JSON-pointer formatting across Drivers. A small declarative `parameterPolicy` object keeps error formatting, concealment, and audit sequencing in one place while keeping policy ownership in the Driver.
4. **Allow forwarding and wait for upstream OpenClaw to reject unsupported parameters:**
   - _Rejected._ Until upstream OpenClaw handles or rejects these parameters on the Codex Harness without falling back to the built-in runtime, forwarding causes ~78-second retry stalls and misleading `408` errors on live clusters ([#8021](https://github.com/openclaw/openclaw-enterprise/issues/8021)). This RFC provides a clean, reversible bridge owned by the Compute Driver.

## Backward compatibility and rollout

- **Additive contract change:** `parameterPolicy` is optional on `AgentChatCompletionsEndpoint`. Existing Compute Drivers, test doubles, and callers require no modifications, and `ErrorDetail` remains unchanged.
- **No persistence or upgrade impact:** No database schema, stored `AgentRevision` shape, or Kubernetes manifest changes. Active revisions immediately evaluate the Driver's Gateway-image-aware `parameterPolicy` upon controller upgrade when `getChatCompletionsEndpoint(revision)` runs, without creating new Agent revisions.
- **Clean per-revision retirement:** Once a future pinned OpenClaw Gateway image supports these parameters on Dedicated Codex (or fails fast natively), Kubernetes Compute qualifies that Gateway image so newly deployed revisions narrow or omit `parameterPolicy` while existing revisions on older saved Gateway images stay protected until redeployed.

## Verification plan

1. **Compute conformance tests (`tests/conformance/kubernetes-compute.test.mjs`):**
   - Assert `KubernetesComputeDriver.getChatCompletionsEndpoint` returns the 9-field `parameterPolicy.unsupportedParameters` list with `omitEmptyArrayParameters: ["stop"]` for Dedicated Codex revisions (covering both configured default and saved `revision.compute.runtimeInputs` Gateway images, plus unqualified/custom images) and omits `parameterPolicy` for Embedded OpenClaw and Dedicated OpenClaw revisions.
2. **Harness-agnostic relay integration tests (`tests/integration/agent-http-chat.test.ts`):**
   - Verify the relay enforces an arbitrary synthetic `endpoint.parameterPolicy` returned by a mocked `getChatCompletionsEndpoint` on an Embedded OpenClaw Agent (proving the relay reads only `endpoint.parameterPolicy`, never `revision.harness`).
   - Verify **both** `omitEmptyArrayParameters` modes at the relay boundary: `stop: []` passes through when `"stop"` is listed in `omitEmptyArrayParameters`, and `stop: []` is rejected with `400 INVALID_REQUEST` (`code: "INVALID_VALUE"`, `path: "/stop"`) when `"stop"` is listed in `unsupportedParameters` but omitted from `omitEmptyArrayParameters`.
   - Verify nullish (`null`/`undefined`) passthrough, falsy scalar (`0`, `false`, `""`) rejection, deduplicated deterministic JSON-pointer details in Driver order capped at 32 entries, fail-closed `503 DEPENDENCY_UNAVAILABLE` on invalid Driver declarations, and `403`/`404`/`503` ordering.
3. **PostgreSQL request audit tests (`tests/integration/postgres-agent-chat-parameters.test.ts`):**
   - Verify refused requests write `openclaw.api.request.result` (when Control Plane audit is on), write zero `openclaw.agents.chat.*` rows, preserve audit-off behavior, and preserve concealed-Agent `404` responses.
4. **Live deployed Dedicated Codex proof:**
   - Re-verify immediate `400 INVALID_REQUEST` (`code: "INVALID_VALUE"`) with zero Gateway/Codex traffic for unsupported parameters on a live cluster once PR [#8024](https://github.com/openclaw/openclaw-enterprise/pull/8024) adopts this contract.
   - For allowed controls:
     - Non-streaming (`stream: false`): verify HTTP `200` with non-empty completion output.
     - Streaming (`stream: true`): read the full SSE response, verify expected assistant completion deltas and terminal `data: [DONE]`, and assert **zero native SSE error events** (per [HTTP Chat Reference](../../docs/reference/agent-http-chat.md), HTTP `200` plus `[DONE]` alone does not prove success). If streaming remains blocked by the prior append-only stream qualification limit on the pinned runtime ([HTTP Chat Testing](../../docs/testing/agent-http-chat.md)), record that streaming qualification gap explicitly rather than reporting SSE as passed while refusal and JSON checks pass.
