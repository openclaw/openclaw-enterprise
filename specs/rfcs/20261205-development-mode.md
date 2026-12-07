---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# One development mode for an Installation

## Decision

Require **`occ.development: true`** whenever OpenClaw Enterprise (OCE)
delivers an application credential that Agent code, its Harness or its
tools can read or copy. Check every credential in the deployment. One
readable value requires opt-in, even if a proxy protects the model key.

For example, a Gateway can use a webhook token in either mode when Agent
code cannot read it. In Embedded OpenClaw the Gateway and Harness share
the credential environment. A tool can copy that same token, so the
operator must opt in.

The Installation operator sets this Boolean in `installation.yaml`.
The OpenClaw Control Plane (OCC) API and Worker read it at startup.
It defaults to `false`. Reject other types. An Agent owner cannot override it.

```yaml
occ:
  cluster: local
  development: true
```

## Which deployments require development mode?

Check the actual recipient and what it can retrieve. Include environment
variables, mounted files, shared storage and helpers that return a usable
bearer. A short lifetime or a narrow scope still lets a tool copy a token.
Count a placeholder as protected only when the real value stays with a
trusted component and the Agent cannot retrieve it.

These are examples of the rule on supported paths.

| Delivery                                                                                                                                                 | When does it require opt-in?                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Gateway settings](../../docs/reference/configuration/secrets.md)                                                                                        | Embedded tools can read startup values such as a webhook or skill key. A separate Gateway can receive its own credentials, including Slack tokens, when Agent code cannot read them. Slack requires Dedicated execution.                                                |
| Model access                                                                                                                                             | Embedded OpenClaw, plain Kubernetes Dedicated Codex and the [default Strands receiver](../../docs/reference/drivers/strands-box.md#default-container-receiver) give the Harness a usable value. All require opt-in. The latter two keep it out of the separate Gateway. |
| [Git](../../docs/reference/repository-credentials.md)                                                                                                    | The installed repository broker gives its client a copyable session bearer. That requires opt-in even though the GitHub token stays with the sender. Native Git can use a placeholder and proxy injection in either mode.                                               |
| [Plugins](../../docs/reference/drivers/openclaw-plugin.md) and [Template bindings](../../docs/reference/credential-sources.md#bind-a-source-to-an-agent) | Supported proxied CLI and MCP requests can use placeholders in either mode. A helper that returns only a placeholder keeps that property. Giving a tool the actual value would require opt-in and a supported delivery path.                                            |
| [Channel proxy](../../docs/reference/drivers/kubernetes-compute/channel-egress.md)                                                                       | Envoy can use its upstream account in either mode when the Agent cannot read the staged value.                                                                                                                                                                          |

OpenShell injection and the trusted [stock Strands launcher](../../docs/reference/drivers/strands-box.md#stock-launcher-preview)
can keep the model key from Agent code. Keep plain Dedicated Codex available
for development until it has a protected path. Never fall back to exposing
a credential when a proxy refuses a request.

This setting covers credentials OCE supplies to use an application or
service. OCC transport, bootstrap and workload identities retain their own
controls. A downstream service token obtained with such an identity still
counts if OCE makes it readable. The setting cannot police values a user
pastes into a prompt, credentials installed independently on an
[SSH host](../../docs/reference/drivers/ssh-compute.md#credentials-and-supported-boundaries),
or a trusted recipient that discloses a key outside its contract.
Operators must still protect storage, workloads and authorized endpoints.

## Why keep NODE_ENV separate?

Suppose you use Local Setup to test Embedded OpenClaw. You want the Harness
to read a test key. You still need OCC to start as a Kubernetes service.

- **`NODE_ENV=production`** tells the API and Worker how to start. The OCC Helm
  chart sets this for both Pods, even in [Local Setup](../../docs/guides/quickstart.md).
- **`occ.development: true`** allows Agent-readable delivery on that
  Installation, subject to the usual permissions.

Helm installs the Kubernetes workloads. Our chart tells the API to listen on
the Pod IP so other Pods can reach it. With `NODE_ENV=development`, the API
allows loopback, or `0.0.0.0` with a trusted development bridge. It rejects
the Pod IP and exits. The modes also differ in how they handle authentication.
Production requires an explicit authentication secret.

Docker Compose uses the development bridge and can keep `NODE_ENV=development`.
With either startup mode, operators use the same `occ.development` setting in
`installation.yaml` to allow Agent-readable delivery.

The [OpenShell TokenService preview](https://github.com/openclaw/openclaw-enterprise/pull/7231)
used `NODE_ENV` to restrict where operators could select the Driver.
[Some OpenShell writes](https://github.com/ai-openshell/openshell/issues/5931) select a Provider by name.
Another administrator could replace it between OCC's check and its write.
[Removing the restriction](https://github.com/openclaw/openclaw-enterprise/pull/8109)
required operators to [control those Workspaces](../../docs/reference/credential-sources/openshell.md#protect-each-namespaces-workspace).
That requirement applies in both modes.

## What changes for operators?

- **Local Setup** writes `occ.development: true` for a new test Installation.
  Warn the operator that Agent tools can copy credentials.
- **Custom installations** default to off. To opt in, set the value before
  the renderer computes the Helm checksum. For production, use a supported
  delivery path that keeps credentials out of Agent tools.

The `openclaw` and `codex` examples need opt-in for their intended workloads.
They select Embedded OpenClaw and plain Kubernetes Dedicated Codex, respectively.
We plan to retire these two profiles separately and keep the shared renderer.
For any profile, custom input or Preset, check which credentials the workload
can read.

### Turn development mode off

Use these steps if a running Agent received a readable credential.

Changing the file cannot withdraw a credential from a running Agent. Old Workers
also keep their startup setting and can still claim work. Use the existing
[maintenance procedure](../../docs/guides/deploy/production-installation-changes.md).

1. Pause deployments and provisioning. Let pending direct launches finish
   or fail. Keep Stop and cleanup available.
2. Stop affected Agents. Confirm their workloads and staged copies are gone.
   Rotate any credential that tools might have copied.
3. Leave the setting absent or set it to `false` and restart OCC.
   Reopen deployment only after every API and Worker runs with the
   restriction in effect.

Apply the current setting to every launch, including saved revisions. Refuse
unsupported configurations. When an input switches to Sources, operators
recreate old credentials. OCC does not import them.

## Interface changes

### APIs

The API and Worker use one decision based on the selected delivery paths.
Evaluate each recipient, including any additional readable copy. Reject a
path whose required isolation the selected implementation cannot provide.

- **API.** Check deployment requests, including guided provisioning. If
  blocked, name the workload, risk and setting. Create no revision or job.
- **Worker.** Check again before stopping a predecessor or fetching a value.
  This covers queued launches, retries and repair after the setting changes.
  Keep drafts, Stop, withdrawal and cleanup available.

A setup command can avoid asking for a key that OCC will refuse to use.
For example, the local [`first-agent` command](../../scripts/first-agent.ts)
saves or replaces a key before requesting deployment. Use the effective setting
from its existing `GET /installation` call and the selected setup.
If the command cannot confirm its selection, stop before asking for or
writing the key. The command cannot change the setting.

### IAM

No changes. For Source delivery, check exact use permission for the deployer
and Agent. The setting grants neither.

### Database entities

The setting needs no database field. Check its current value even for a
saved revision. The separate model conversion changes the constraints on
stored bindings and revisions. Remove the Agent's old Secret reference
when its callers use Sources.

### Driver contracts

OCC checks the setting. Both TokenService owners keep their existing
placement and access requirements. Opt-in grants no permission, credential
type, route or transport. Check who can read the value for each new recipient.

Before a user enrolls a key, Compute can check whether the Harness supports
the requested API key or Codex access token. Its validation input needs only
the login method for this check. Admission and launch still require the
exact authorized Source.

The default receiver and plain Kubernetes Codex are development exceptions
to the [Dedicated proxy rule](20261126-credential-source-consolidation.md).
Use the Harness Source reference for their model inputs. Preserve the
supported API key and imported Codex access token logins. The Source preset
distinguishes them.

The stock Strands launcher has two paths. Managed delivery uses the selected
Credential Proxy. In dedicated-key mode the trusted launcher reads a static key
and the child gets a placeholder. This protects the value from the child, but
does not select a Credential Proxy or enforce a managed grant. This RFC leaves
the future of dedicated-key mode open. A missing or withdrawn managed grant
must never switch the Agent to that path.

For direct startup delivery from a Source, require an explicit, ready
**static** Source in the Agent's Namespace. Reject rotating OAuth and GitHub
installation credentials on that path. The Worker resolves the authorized
value through TokenService. Extend the existing Worker to Compute startup
handoff to identify the intended recipient. Recheck authorization before use.

- For Embedded, reuse the Gateway revision copy.
- For Dedicated, give Compute a guarded way to obtain the Harness input.
  Stage it only for that revision's actual reader, including the receiver
  in a Strands Sandbox. Keep it out of the separate Gateway. Never substitute
  this path for an admitted proxy binding.

A restarted workload uses its revision's copy. Redeploy to pick up a new
value. Compute must wait for all readers, including Sandbox Pods, to stop
before deleting the copy. Retry failed cleanup, including abandoned revisions.
Keep the original Source intact. Namespace workload managers remain trusted.

## Simplifications

One setting lets the operator permit all supported Agent-readable delivery
on a test Installation. Separate switches per provider or Plugin would make
the same exposure depend on how the operator selected it. Use separate
installations when teams need different boundaries.

## Acceptance Criteria

- **AC1.** With the setting absent or false, refuse a readable credential
  before creating deployment work. Show the same decision for a Preset.
  Opt in and verify that only the intended recipient gets the credential.
  Check restart, redeploy, withdrawal and deletion order. Reject
  missing exact grants and renewable Sources on static-only paths in both modes.
- **AC2.** Check a webhook binding independently of model delivery. With
  development off, refuse the shared Embedded copy and allow the isolated
  Gateway copy. With it on, exercise Embedded startup. Check that an isolated
  Envoy copy alone needs no opt-in.
- **AC3.** With the setting off, allow supported proxied model, Plugin and Git
  requests. Verify placeholders, denied requests and no raw fallback.
  Check a mixed deployment and a copyable broker bearer.
- **AC4.** Start a test Agent with Local Setup and normal Helm startup checks.
  On a restricted Installation, stop initial setup and key replacement before
  asking for or writing a refused credential.
- **AC5.** Disable development with work pending. Verify a new Worker refuses
  a queued launch, retry or repair before credential use or predecessor Stop.
  Keep status, withdrawal, Stop and cleanup available.

## Delivery and verification

This RFC proposes the rule. Verify enforcement in OCC and Local Setup.
Track the caller conversions in the
[Source consolidation plan](../plans/20261126-credential-source-consolidation.md).
Verify each recipient with its real runtime before claiming support.
