---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# One development mode for an Installation

## Decision

Require the Installation operator to opt in before Agent tools can receive
a real model key in any of the three deployments below. Add one Boolean,
`occ.development`, to `installation.yaml`. It defaults to `false`. Reject non-Boolean values.

```yaml
occ:
  cluster: local
  development: true
```

For example, a developer can enable this setting to test chat with Dedicated
Codex on plain Kubernetes. Codex and its tools can copy the key. With the
default setting, OpenClaw Control Plane (OCC) refuses the deployment and
points the operator to a supported Credential Proxy.

## Which deployments require development mode?

| Requires `occ.development: true`                                                                            | Who can read the model credential?                                                                                                                |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Kubernetes Embedded OpenClaw](../../docs/reference/drivers/kubernetes-compute.md#execution-modes)          | The Gateway, Harness and tools share a Pod.                                                                                                       |
| [Default Strands Box receiver](../../docs/reference/drivers/strands-box.md#default-container-receiver)      | Codex and its tools in the Sandbox. The separate Gateway gets no model key.                                                                       |
| [Plain Kubernetes Dedicated Codex](../../docs/reference/drivers/kubernetes-compute.md#sandbox-provisioning) | Kubernetes Compute runs the Harness itself. Codex and its tools can read the API key or imported access token. The separate Gateway gets neither. |

Keep plain Dedicated Codex available this way until it has a Credential Proxy.
A future proxy path can run in either mode once it enforces approved requests
and keeps the key out of the Harness. Direct delivery still requires opt-in.

**Either mode permits** supported proxied models, explicit Gateway credentials
such as Slack tokens, and either TokenService with its supported Drivers.
The [stock Strands launcher](../../docs/reference/drivers/strands-box.md#stock-launcher-preview)
uses a trusted interceptor and gives Codex a placeholder. Keep its existing
restrictions. [SSH hosts](../../docs/reference/drivers/ssh-compute.md#credentials-and-supported-boundaries)
continue to manage their own runtime credentials.

## Why keep NODE_ENV separate?

`NODE_ENV` controls how each process starts. Even the default
[Local Setup](../../docs/guides/quickstart.md) runs Helm with
`NODE_ENV=production`. A developer testing Codex there still needs the Helm
listener, authentication and image checks. Changing the process mode would
change those too.

The [OpenShell TokenService preview](https://github.com/openclaw/openclaw-enterprise/pull/7231)
reused that process setting. [Some OpenShell writes](https://github.com/ai-openshell/openshell/issues/5931) select a Provider by name.
Another administrator could replace it between OCC's check and its write.
[Removing the restriction](https://github.com/openclaw/openclaw-enterprise/pull/8109)
required operators to [control those Workspaces](../../docs/reference/credential-sources/openshell.md#protect-each-namespaces-workspace).
That requirement applies in both modes.

## What changes for operators?

- **New local clusters.** Local Setup writes `true` when it generates a test
  Installation. Tell the operator that tools can read keys. Keep `NODE_ENV`
  unchanged.
- **Existing installations.** Leave saved files unchanged. Omitting the flag
  turns it off. Both [custom Helm profiles](../../docs/guides/deploy/installation-profiles.md#choose-a-profile)
  use affected deployments. The renderer defaults to off. If the operator opts
  in, write the setting before computing the Helm checksum.
- **Upgrades.** Check running revisions and planned redeployments. If the new
  settings block either, refuse the upgrade before stopping any Agent. Name
  each affected Agent and profile. Retry after moving to a supported proxy,
  stopping the affected Agents or opting in on an isolated installation.
- **Turning it off.** Pause launches and stop affected Agents. [Roll out the
  updated file](../../docs/guides/deploy/production-installation-changes.md)
  to both API and Worker before resuming. Old Workers keep their startup
  settings. Kubernetes can restart a Pod with its existing key. Rotate any
  key that tools might have copied.

## Interface changes

### APIs

The existing deploy and provisioning operations gain one refusal. OCC uses
the trusted Installation and actual workload placement. Callers cannot
override the setting. Apply the check to existing Namespace Secret inputs
and to Credential Source bindings.

1. Check before accepting deployment, including guided provisioning. On
   refusal, name the profile, risk and setting. Create no revision or deploy
   work. First Agent reports a known refusal before asking for or
   replacing a key.
2. Check again in the Worker against the saved placement and current
   Installation. Cover queued launches, retries and repair. Refuse before
   stopping a predecessor or fetching a model key. Keep drafts, Stop,
   withdrawal and cleanup available.

### IAM

No changes. For Source delivery, check exact use permission for the deployer
and Agent. The setting grants neither.

### Database entities

No changes. Check the current setting even for a saved revision.

### Driver contracts

Keep the setting in OCC. No new Driver method is needed. The default receiver
and plain Kubernetes Codex are development exceptions to the
[Dedicated proxy rule](20261126-credential-source-consolidation.md).
Never switch to direct delivery when a proxy fails.

As each direct path moves to Sources, preserve its supported login formats.
Require an explicit, ready **static** Source in the Agent's Namespace.
Reject renewable credentials such as OAuth and GitHub installation tokens.
Keep all provider, endpoint and placement restrictions.

The Worker resolves the value through TokenService. Compute stages a copy
for the intended workload and revision. Namespace workload managers can
also access it. Redeploy to pick up a replacement. Remove the copy after
its readers stop, including abandoned revisions.

## Simplifications

Reuse one placement check in admission and execution. A warning alone lets
an ordinary deployment expose a key. Separate Driver switches would give
operators more choices but scatter the decision across settings.

One switch lets an operator permit **all** listed configurations. Use separate
installations if teams need different boundaries. Keep one list in the
[settings reference](../../docs/reference/settings.md) and announce additions.
A preview label alone imposes no restriction.

## Acceptance Criteria

- **AC1.** On Helm, try each listed deployment with an authorized user.
  Verify refusal by default. Opt in, complete a model request and check
  where the key is available. Revoke exact Source use and verify refusal
  even with development mode on.
- **AC2.** Complete First Agent on a new local cluster with Helm's production
  checks intact. On upgrade, verify refusal leaves a running Agent intact.
- **AC3.** Resume queued work after disabling development mode. Verify no
  replacement starts or receives a key. Verify Stop and cleanup still finish.
- **AC4.** With the flag off, exercise a proxied model and a Gateway
  credential. Deny proxy authorization and verify no direct fallback.

## Delivery and verification

No acceptance case has run. Implement the setting with Local Setup, deployment
and upgrade checks. Track the caller conversions in the
[Source consolidation plan](../plans/20261126-credential-source-consolidation.md).
Verify each recipient with its real runtime before claiming support.
