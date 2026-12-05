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

Suppose you use Local Setup to test Embedded OpenClaw. You want the Harness
to read a test key. You still need OCC to start as a Kubernetes service.

- **`NODE_ENV=production`** tells the API and Worker how to start. The OCC Helm
  chart sets this for both Pods, even in [Local Setup](../../docs/guides/quickstart.md).
- **`occ.development: true`** lets that Installation deploy the three
  configurations above, subject to the usual permissions.

Helm installs the Kubernetes workloads. Our chart tells the API to listen on
the Pod IP so other Pods can reach it. With `NODE_ENV=development`, the API
allows loopback, or `0.0.0.0` with a trusted development bridge. It rejects
the Pod IP and exits. The modes also differ in how they handle authentication.
Production requires an explicit authentication secret.

Docker Compose uses the development bridge and can keep `NODE_ENV=development`.
With either startup mode, operators use the same `occ.development` setting in
`installation.yaml` to allow the three deployments.

The [OpenShell TokenService preview](https://github.com/openclaw/openclaw-enterprise/pull/7231)
used `NODE_ENV` to restrict where operators could select the Driver.
[Some OpenShell writes](https://github.com/ai-openshell/openshell/issues/5931) select a Provider by name.
Another administrator could replace it between OCC's check and its write.
[Removing the restriction](https://github.com/openclaw/openclaw-enterprise/pull/8109)
required operators to [control those Workspaces](../../docs/reference/credential-sources/openshell.md#protect-each-namespaces-workspace).
That requirement applies in both modes.

## What changes for operators?

OCC checks which workload receives the model credential and how it gets
there. A Preset or renderer profile cannot override the Installation setting.

- **Local Setup** writes `occ.development: true` for a new test Installation.
  Tell the operator that Agent tools can read the key.
- **Custom installations** default to off. To opt in, set the value before
  the renderer computes the Helm checksum. For production, use a supported
  Credential Proxy that keeps the model key out of the Agent's tools.

Both current renderer examples need opt-in for their intended workloads.
`openclaw` targets Embedded OpenClaw. `codex` targets plain Kubernetes
Dedicated Codex. We plan to retire both named profiles separately and keep
the shared renderer. The same rule applies to workloads selected through
custom inputs or Presets.

### Upgrade an existing installation

Controllers that predate this setting reject the field. Keep the
installed file and mounted Secret valid for restart and recovery. To keep
direct delivery, set
`occ.development: true` in the [candidate Installation](../../docs/guides/deploy/production-upgrade.md#include-reviewed-settings)
for the **same upgrade** that installs the new controller.

- Both upgrade checks (`upgrade-production` and `upgrade-production-images`)
  must allow this Boolean change. Keep every other protected setting check.
- Check each revision the upgrade keeps running and each saved draft it
  will deploy. Use the candidate setting. Omission means off.
- If a placement is blocked or cannot be checked, refuse the upgrade before
  stopping any Agent. Name the affected Agents and workloads. Resolve missing
  information, move to a supported proxy, stop those Agents or opt in.
- Switch to the candidate settings only after the old API and Workers stop.
  Keep the original settings with the old image for recovery.

### Turn development mode off

Use exclusive maintenance even for a [settings-only change](../../docs/guides/deploy/production-installation-changes.md).
An old Worker can claim work during a rolling update. It keeps the setting
it read at startup.

1. Block new deployments and provisioning. Check queued and claimed work.
   Wait for pending direct launches to finish or fail under the old policy.
   Keep maintenance in effect while any can still start.
2. Stop affected Agents. Keep cleanup running until their workloads and
   staged keys are gone. An accepted Stop only queues work.
3. Retire all old API and Worker processes. Verify their replacements
   have development mode disabled. Only then resume admission.

Rotate any key that tools might have copied.

## Interface changes

### APIs

Use one placement decision for the running Installation. Apply it to
existing Namespace Secret inputs and to Credential Source bindings.
Callers cannot override it.

- **First Agent.** Return the effective decision for each supported model
  placement in the existing authenticated `GET /installation` capabilities.
  Before prompting, reading a key or writing a credential, First Agent checks
  its selected placement. If it is blocked or unknown, stop and explain why.
- **Deployment admission.** Check the actual placement again, including
  guided provisioning. On refusal, name the workload, risk and setting.
  Create no revision or deploy work.
- **Worker.** Check the saved placement against the current Installation
  before stopping a predecessor or fetching a model key. Cover queued
  launches, retries and repair. Keep drafts, Stop, withdrawal and cleanup
  available.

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
  Verify refusal by default, including when a Preset selects the same
  workload. Opt in, complete a model request and check where the key is
  available. Revoke exact Source use and verify refusal
  even with development mode on.
- **AC2.** Complete First Agent on a new local cluster with Helm's production
  checks intact. With direct delivery disabled, verify no key prompt,
  enrollment or replacement on first use or `--replace-key`.
- **AC3.** Disable the setting through Helm with a launch pending. Verify
  admission stays closed through Stop completion and old Worker retirement.
  Separately, give a new Worker a retry queued under the old settings.
  Verify it refuses the launch before fetching a key.
- **AC4.** With the flag off, exercise a proxied model and a Gateway
  credential. Deny proxy authorization and verify no direct fallback.
- **AC5.** Upgrade an older release where the running revision and saved
  draft use different placements. Check the one the upgrade will use.
  Verify refusal leaves the Agent running and the old controller restartable.
  Retry with the candidate opt-in and verify redeployment. An unrelated
  protected change must still fail.

## Delivery and verification

No acceptance case has run. Implement the setting with Local Setup, deployment
and upgrade checks. Track the caller conversions in the
[Source consolidation plan](../plans/20261126-credential-source-consolidation.md).
Verify each recipient with its real runtime before claiming support.
