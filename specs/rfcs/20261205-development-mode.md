---
status: Proposed
implementation_status: Partially implemented
author: stevenlee-oai
---

# Choose development mode for each Agent deployment

## Decision

Reject an unsafe deployment unless the deployer sets `development: true`.
Save the choice on that Agent revision. Each new deployment defaults to off.

A deployment is **unsafe** if any of the following is true.

- The Agent runs Embedded.
- The Agent runs without a Sandbox that isolates its code.
- The Agent, its Harness or its tools can obtain **any usable credential**
  that OpenClaw Enterprise supplies for an application or service.

The first two rules apply even if the Agent has no credentials.

## Can the Agent get the credential?

Imagine running a command as the Agent in the model Pod. Could you get the
API key? If so, require development mode. It makes no difference whether
you read the key from a file, find it in the environment or get it from a
helper.

Now suppose the Agent, Harness and tools see only a placeholder and cannot
retrieve the key. A trusted Credential Proxy adds it to approved requests.
A sandboxed Agent can make that model call with development mode off.

Check **every** credential. One readable Git broker token makes the same
deployment unsafe, even if the token expires in minutes. A webhook secret
that only an isolated Gateway can read needs no opt-in. If the Agent can
retrieve it through the Gateway, require opt-in.

Internal workload identities keep their own controls. Count any application
credential the Agent can obtain through them.

## Interface changes

### APIs

Accept the optional Boolean `development` on Deploy, first deployment and
guided provisioning. Explain who can read each exposed credential.
Setup must check eligibility before collecting or replacing a key.

OpenClaw Control Plane (OCC) checks the deployment before obtaining credentials,
stopping the previous revision or queuing work. On refusal, explain why and
create no revision. The Worker checks the saved choice and current permissions
before launch, retry or repair.

### IAM

Any authorized deployer can opt in. Both the deployer and the Agent still
need permission to use each Source. Keep all network and delivery restrictions.
If the Proxy denies access, never give the Agent the credential directly.

### Database entities

Report the choice from the immutable revision. A retry of a first or guided
deployment can return the original result only if the choice matches.
Omitted and `false` are equivalent.

### Driver contracts

Compute can check the login method before enrollment without reading a key.
Direct model delivery requires a ready static Source in the Agent's Namespace.
Plain Kubernetes Codex and the default Strands receiver can use a supported
API key or imported Codex token as a development exception to the
[Dedicated proxy rule](20261126-credential-source-consolidation.md).

Recheck grants before fetching the value from TokenService. Give the revision
copy only to the Embedded Gateway or the intended Dedicated Harness.
Restart reuses it. Redeploy to replace it. Once all readers stop, remove the
copy and retry failed cleanup. Keep the Source. Rotate any exposed credential.

## Simplifications

No Installation setting is needed. A Preset or previous deployment cannot
opt in. Future [Guardrails](https://github.com/openclaw/openclaw-enterprise/pull/2968)
could let an Installation or Namespace prohibit development mode.

## Acceptance Criteria

Record real deployment results in the [Source consolidation plan](../plans/20261126-credential-source-consolidation.md).

- **AC1.** Reject Embedded and unsandboxed execution independently without opt-in.
- **AC2.** Allow a sandboxed Agent with protected credentials. Add one readable
  credential and verify refusal.
- **AC3.** Repeat with opt-in. Deploy that Agent and leave other Agents unchanged.
- **AC4.** Verify all three entry points, replay and refusal before setup changes
  a key. Start after Stop and rollback default to off on a new deployment.
- **AC5.** Revoke access while work is queued. Refuse launch and preserve Stop,
  withdrawal and cleanup. Verify restart and replacement separately.
- **AC6.** Reject missing grants and renewable direct inputs even with opt-in.
  Verify Proxy denial leaves the Agent without the real credential.
