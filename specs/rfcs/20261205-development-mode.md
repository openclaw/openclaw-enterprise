---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# Choose development mode for each Agent deployment

## Decision

A developer can run an Embedded test Agent without opting other Agents into
development mode. The deployer requests `development: true` for that deployment.
OpenClaw Control Plane (OCC) saves the choice on the immutable Agent revision.
Omitting it on a new deployment means **off**, even if the previous revision
used development mode.

Require opt-in when **any one** of these conditions holds.

- The Agent runs Embedded.
- The Agent runs without a Sandbox that isolates its execution.
- Agent code, its Harness or its tools can read or copy a usable application credential.

An Installation or Namespace can restrict this choice. A **ceiling** is the
most permissive setting a deployment may request. If either applicable ceiling
forbids development, reject every request for `true`, even for an otherwise
isolated workload or an Installation administrator. A ceiling can never opt
an Agent in. The [policy questions](#unresolved-questions) below concern
how operators set these limits and what an absent limit means.

This replaces the earlier proposal for an Installation-wide `occ.development`
switch. It also covers credential-free Embedded and unsandboxed execution.

## Which deployments require development mode?

Check execution first. For example, plain Kubernetes Dedicated Codex runs its
Harness under Compute. A separate Gateway does not supply a Sandbox.
Selecting a Driver that only checks network policy does not isolate execution
either. Both cases need opt-in even if no credential is delivered.

Then check **every recipient**. Follow environment variables, files, shared
storage and helpers that return a usable credential. A short-lived or narrowly
scoped token still counts. A placeholder works only if the actual value stays
with a trusted component and Agent code cannot retrieve it.

| Path                                                                                                                                             | What the Agent can use                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Gateway settings](../../docs/reference/configuration/secrets.md)                                                                                | Embedded tools can copy a webhook or skill key from the shared Gateway. An isolated Gateway can use its own credentials, including Dedicated Slack tokens, without triggering the credential rule.                                                         |
| Model startup                                                                                                                                    | Embedded OpenClaw, plain Kubernetes Codex and the [default Strands receiver](../../docs/reference/drivers/strands-box.md#default-container-receiver) give the Harness a usable value. Each needs opt-in. A separate Gateway never receives that model key. |
| [Git](../../docs/reference/repository-credentials.md)                                                                                            | The installed broker gives the Harness a copyable session bearer. That requires opt-in even though the GitHub token stays remote. Native proxy injection can keep both out of Agent tools.                                                                 |
| [Plugins](../../docs/reference/drivers/openclaw-plugin.md) and [Templates](../../docs/reference/credential-sources.md#bind-a-source-to-an-agent) | A trusted proxy can replace a placeholder on an approved request. If a supported helper returns the usable value instead, require opt-in.                                                                                                                  |
| [Channel proxy](../../docs/reference/drivers/kubernetes-compute/channel-egress.md)                                                               | Envoy can use its own upstream account without triggering the credential rule when the Agent cannot read the staged value.                                                                                                                                 |

A sandboxed Agent that uses only protected paths can run with development off.
One readable copy changes that result, even if a proxy protects the model key.
Never fall back to direct delivery when a proxy refuses a request.

The credential rule covers application and service credentials supplied by
OpenClaw Enterprise (OCE). Bootstrap, control-plane transport and workload
identities retain their own controls. A downstream application token returned
through such an identity still counts. OCE cannot control a key pasted into a
prompt or installed independently on an [SSH host](../../docs/reference/drivers/ssh-compute.md#credentials-and-supported-boundaries).
Operators must protect storage, endpoints and trusted recipients.

## What changes for operators?

- **Deploy.** Ask for development mode on the individual deployment. Show who
  can read credentials and whether policy permits the request. Leave the
  choice off for a new deployment. Creating a draft or choosing a Preset,
  Source, profile or previous revision never opts in.
- **Local Setup.** Explain the request before collecting a test credential.
  A local cluster, a Helm installation and a development build all use the
  same rule. The current `openclaw` and `codex` renderer examples select
  affected workloads. Retiring those examples separately leaves the rule
  unchanged for the shared renderer and custom inputs.

### Turn development mode off

Deploy a supported workload with development off. To prohibit future use,
restrict the applicable ceiling. Changing policy cannot retract a copied
value or stop a running process. Stop affected Agents, confirm retirement
and rotate credentials that tools could have copied.

### Why keep NODE_ENV separate?

`NODE_ENV` controls how OCC itself starts, including authentication and bind
addresses. The Helm chart runs OCC in production mode even for
[Local Setup](../../docs/guides/quickstart.md). Neither value authorizes a deployment.

The [OpenShell TokenService preview](https://github.com/openclaw/openclaw-enterprise/pull/7231)
once used that startup mode to restrict Driver selection.
[Removing the restriction](https://github.com/openclaw/openclaw-enterprise/pull/8109)
required operators to [control the Workspace](../../docs/reference/credential-sources/openshell.md#protect-each-namespaces-workspace)
because [some Provider writes](https://github.com/ai-openshell/openshell/issues/5931)
select by name. That requirement still applies in both deployment modes.

## Interface changes

### APIs

Add an optional Boolean `development` to Deploy, first deployment and guided
provisioning. Reject other types. Report the saved choice on the revision.
Keep the requested value separate from the effective policy shown to the caller.

1. **Admission.** Resolve the actual workload and recipients. Check the
   request and current limits before acquiring credentials, stopping a
   predecessor or creating deployment work. Recheck at admission if inputs
   can change. On refusal, explain the condition or limiting scope. Create
   no revision or launch job. A failed policy lookup cannot establish permission.
2. **Replay.** Include the choice in first-deployment and guided request
   identity. Omitted and `false` mean the same thing. An identical retry or
   receipt lookup can recover the original result. A changed choice cannot.
   Guided provisioning carries the accepted choice to first deployment.
3. **Execution.** The API and Worker share the decision. For queued work,
   retries or repair of the same revision, the Worker checks its saved choice
   against current limits before new effects. A new Deploy needs a fresh choice,
   including [Start after Stop](../../docs/reference/agents/deployment.md) or a
   rollback that deploys an older configuration. Keep inspection, Stop,
   withdrawal and cleanup available after refusal.

Setup clients can use existing scoped capability and permission responses.
For example, the local [first-agent command](../../scripts/first-agent.ts)
can ask before requesting or replacing a model key. If it cannot confirm that
the requested deployment is allowed, stop before changing the credential.
OCC remains responsible for admission and launch.

### IAM

Keep existing authorization. Require exact Source use by the deployer and
Agent. Development mode grants no rights, routes, transports or additional
credential types. A broader grant cannot override a ceiling.

### Database entities

Save the Boolean with the admitted revision and the existing request or
provisioning records needed for replay. Keep one choice per deployment.
Editing an Agent cannot change the choice for queued work.

### Driver contracts

OCC owns this decision. Use actual execution placement and the delivery
contract of each selected Driver. Refuse unsupported paths in either mode.
Before enrollment, Compute can validate a supported login method without
the value. Admission and launch still require the exact authorized Source.

For direct model startup, the default Strands receiver and plain Kubernetes
Codex are development exceptions to the [Dedicated proxy rule](20261126-credential-source-consolidation.md).
Preserve supported API key and imported Codex access token logins. The Source
preset distinguishes them. Both TokenService owners keep their placement and
access limits.

- Require a ready static Source in the Agent's Namespace for direct startup.
  Reject renewable OAuth and GitHub installation credentials on that path.
  Resolve through TokenService and recheck authorization before use.
- Reuse the Embedded Gateway revision copy. For Dedicated, stage the value
  only for the actual Harness reader, including the Strands receiver. A
  restarted workload uses the same copy. Redeploy to pick up replacements.
- Wait for all readers, including Sandbox Pods, to stop before deleting a
  copy. Retry cleanup for failed or abandoned work. Keep the Source intact.
  Namespace workload managers remain trusted.

The [stock Strands launcher](../../docs/reference/drivers/strands-box.md#stock-launcher-preview)
has two paths. Managed delivery uses the selected Credential Proxy. The
older launcher reads a dedicated key and gives the child a placeholder.
It lacks the selected Proxy and managed grant. Its future remains a separate
decision. Missing or withdrawn grants never select it as a fallback.

## Simplifications

A single saved request lets reviewers see which revision opted in. Reuse
existing deployment identities and policy checks. Avoid switches for each
provider, separate client policy or a second general policy system.

## Acceptance Criteria

- **AC1.** Refuse credential-free Embedded and unsandboxed deployments
  independently with the choice omitted or false. With permission and
  explicit opt-in, admit the supported cases. An isolated sandboxed deployment
  works without opt-in.
- **AC2.** With execution held constant, distinguish a readable credential
  from a placeholder. Check the copyable broker bearer and a mixed deployment.
  Check a shared Embedded webhook separately from model delivery. Allow an
  isolated Gateway or Envoy copy when no other condition requires opt-in.
- **AC3.** Deny an explicit development request under each restrictive
  ceiling, including for a protected workload and an administrator. Allow
  ordinary eligible deployments. Verify absent limits under the agreed
  default and refuse when OCC cannot establish required policy.
- **AC4.** Verify ordinary, first and guided deployment, identical replay,
  a changed choice and a new deployment after opt-in. Show the saved result.
  Keep setup from collecting or replacing credentials on refusal.
- **AC5.** Tighten a limit with work pending. Block launch, retry, repair or
  reuse before new credential effects or predecessor Stop. Preserve cleanup.
  Verify restart, rotation by redeploy, withdrawal and deletion order.
- **AC6.** Reject missing grants and renewable direct inputs in both modes.
  Verify supported proxied model, Plugin and Git requests, including denial
  without direct fallback. Exercise Local Setup with normal Helm startup.

## Unresolved questions

[Guardrails, #2968](https://github.com/openclaw/openclaw-enterprise/pull/2968)
proposes reusable Installation and Namespace limits. It has no implementation
on main. The existing network ceiling cannot express this rule. This proposal
does not adopt the suggested administrator bypass.

- **Missing limit.** I propose that confirmed absence at one scope add no
  restriction there. A stricter alternative requires explicit permission
  before admitting development. In either case the deployment defaults to
  off, and a failed lookup differs from a confirmed absence.
- **Delivery order.** Decide whether to supply a narrow operator limit now
  or use Guardrails when available. If the revision change lands first,
  keep it from admitting requests whose required policy it cannot establish.

## Delivery and verification

This is a proposal. Track implementation in the
[Source consolidation plan](../plans/20261126-credential-source-consolidation.md).
Verify each delivery path with its real runtime before claiming support.
