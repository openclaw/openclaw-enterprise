---
status: Proposed
implementation_status: Partially implemented
author: kevinlin-openai
---

# Use Codex external sandboxing for provider-managed Agents

- **ID:** RFC-20261222-codex-external-sandbox
- **Created:** 2026-12-22
- **RFC PR:** [#9022](https://github.com/openclaw/openclaw-enterprise/pull/9022)
- **Implementation plan:** [TASK-0060](../plans/0060-codex-external-sandbox.md)

## Summary

Replace the Sandbox endpoint's full-access permission profile with an explicit
external-sandbox selection. OpenShell and Strands Box enforce filesystem, process
and network isolation for dedicated Codex Agents. The Gateway must confirm that
Codex applied the external policy before it sends user input. Codex account
requirements and the Agent's approval policy remain effective.

## Motivation

The two provider Drivers currently request `:danger-full-access`. Native
`workspace-write` can start a nested Bubblewrap sandbox that cannot create its
namespaces inside the provider. Codex 0.164.0 supports an external sandbox policy
for this ownership model. It adds no Codex filesystem protection: the provider
must enforce the restrictions that the Gateway reports to Codex.

## Goals

- Run shell tools through the regular dedicated Agent deployment and chat flow
  with each real provider, including resume, fork and side questions.
- Refuse execution unless the same connection confirms the requested policy,
  network access, approval policy and reviewer for the returned thread.
- Preserve native Codex sandbox and named proxy profile behavior when the
  Sandbox endpoint does not select external execution.

## Scope

Change OpenShell and Strands Box dedicated Codex endpoints only. Do not add an
Agent setting or change Pod privileges, seccomp, credential delivery, deployment
admission, other Harnesses, the `none` Driver or local development overrides.

## Proposal

The [Sandbox Driver](../../docs/reference/drivers/sandbox.md#harness-transport)
owns the external-isolation declaration. Kubernetes Compute projects
`codexSandbox: "external"` as `OPENCLAW_CODEX_PROVIDER_SANDBOX=external` only on
the matching Gateway. Reserve the variable for Compute and reject user overrides,
unknown values, the legacy provider profile, native proxy conflicts and stricter
per-request policy conflicts. A remote URL or Driver name conveys no authority. With external selection, the
resolved transport must be WebSocket and its URL must equal Compute's
`APP_SERVER_URL`. The client cache includes the selection.

Both Drivers configure `sandbox: "read-only"` and `approvalsReviewer: "user"`.
Keep the effective approval policy and existing removal of the Codex network
proxy. OpenShell readiness validates authentication, response shape and reviewer
requirements, and rejects explicit restrictions that forbid read-only setup.
The advertised mode list cannot express external policy. Readiness alone never
authorizes a turn: managed Codex requirements must also allow `external-sandbox`.

### Gateway lifecycle

Use the experimental app-server API and one request path for ordinary turns and
side questions. For `thread/start`, `thread/resume` and `thread/fork`, request
`read-only` without provider `permissions` or `default_permissions`. Verify the
returned sandbox. Fresh setup must be `readOnly`; a loaded resume may already
return the exact external policy. That response does not replace confirmation.
Read requirements to drain pre-update notifications. For loaded external threads,
confirm a read-only settings update first: pinned Codex suppresses notifications
for unchanged settings. Then request and confirm external policy again.
Resume must return the requested ID; fork must return a distinct ID and preserve
the parent thread's confirmation.

Subscribe before sending `thread/settings/update` with the returned thread ID,
effective approval policy, reviewer, and
`sandboxPolicy: { type: "externalSandbox", networkAccess: "restricted" }`.
Serialize updates for the thread. The RPC reply confirms queuing only. Wait for
`thread/settings/updated` on that connection and thread and verify all four
fields in `threadSettings`. Only then send input. Every `turn/start` carries the
same policy and omits `permissions`. Independent provider `command/exec` probes
must pass the policy explicitly because they do not inherit thread settings.

Discard confirmation after disconnect or policy change and repeat setup on
resume. Refusal, mismatch, unsupported RPC and timeout stop execution. Report the
failed step without peer payloads. After a timeout, close the connection so a
late notification cannot authorize another attempt. Never retry with full access
or relax managed requirements. Preserve existing native named-profile checks.

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

Replace `SandboxHarnessEndpoint.codexPermissionProfile?: ":danger-full-access"`
with `codexSandbox?: "external"`. Other fields remain unchanged. Omission keeps
the configured native sandbox and permission checks. OpenShell and Strands Box
produce the new field only for dedicated Codex endpoints; Compute consumes it.

## Simplifications

The smallest implementation keeps confirmation in the existing Gateway client,
where ordinary and side-question requests converge. This avoids parallel policy
state in each caller. It removes provider full-access profile selection and its
readiness prerequisite. No infrastructure simplifications are required.

## Acceptance Criteria

- **AC-1 — Tools and lifecycle:** An authorized operator deploys a dedicated
  Agent with the packaged Gateway, pinned Codex, valid credentials and each real
  provider. Chat writes a unique workspace marker; an independent read verifies
  it before and after fresh-process resume. Verify loaded resume, fork and side
  questions, no full-access requests and no nested Bubblewrap launch.
- **AC-2 — Isolation and approval:** Through those Agents, the provider denies
  a forbidden write and destination. Deny an approval-required action and verify
  no side effect, then approve an action and verify its result. Existing
  credential protections remain effective for each delivery mode.
- **AC-3 — Confirmation:** Drive the real Gateway transport against refused
  requirements, stale and wrong-thread events, missing notification, changed
  reviewer, disconnect and unsupported RPC. Observe zero affected turns. This
  transport proof does not replace real-provider acceptance.
- **AC-4 — Other execution paths:** Native workspace-write and named proxy
  workflows retain their policies. Reject a forged marker and explicit policy
  conflicts. A dedicated OpenClaw worker receives no Codex override.

## Delivery and verification

This RFC was submitted before implementation. Controller selection and Gateway
confirmation are implemented in PR #9022; real-provider qualification remains
pending. Follow
[TASK-0060](../plans/0060-codex-external-sandbox.md#verification). Ship matching
controller and Gateway components. Each provider remains unqualified until its
real checks pass. This task does not authorize a shared deployment or merge.

## Rationale and alternatives

Keeping full access does not express the provider's isolation ownership to
Codex. Native workspace-write requires a nested sandbox that the providers may
not support. Selecting external policy from a URL would let configuration imply
authority without the owning Sandbox Driver. Confirming only the update reply
would permit input before the queued policy is applied.

## References

- [Codex thread protocol](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/app-server-protocol/src/protocol/v2/thread.rs)
- [Codex turn protocol](https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/app-server-protocol/src/protocol/v2/turn.rs)
- [Sandbox provisioning flow](../../docs/flows/openshell-sandbox-provisioning.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]
