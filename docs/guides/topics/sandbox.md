# Sandbox

A Sandbox adds network, filesystem, or process restrictions to an Agent’s
Harness, the process that runs its work. The Compute Driver still owns the
baseline isolation, Agent identity, gateway, and routing. These responsibilities
remain with Compute even when a Sandbox creates the Harness workload.

## When to select a Sandbox

The Installation operator selects the Sandbox Driver. Only dedicated Agents
on bundled Kubernetes Compute can use one. Dedicated native OpenClaw requires
a Sandbox that provisions the Harness and enforces networking, filesystem and
process restrictions. Dedicated Codex without an execution Sandbox requires
[development mode](../../reference/agents/deployment.md#development-mode)
on every deployment.

With the standard Helm chart, you can select the
[OpenShell Sandbox](../../reference/drivers/openshell-sandbox.md#configuration)
in production mode for dedicated Agents running Codex or native OpenClaw.
Set `servicePrincipalCredentials.mode` to `disabled` in Kubernetes Compute.
OpenShell cannot preserve the Agent’s
[projected identity](../../reference/drivers/openshell-sandbox.md#workload-identity).
For [managed Sources](../../reference/drivers/openshell-sandbox/harness-providers.md#managed-credential-delivery),
the Harness uses placeholders and the paired Credential Proxy supplies credentials.

[Production isolation still needs verification](../../reference/drivers/openshell-sandbox.md#remaining-qualification-work).
In particular, block Agent Gateways from calling OpenShell management RPCs.
OCC stops deployment if required containment or identity checks fail.

Upstream OpenClaw has a separate
[OpenShell sandbox backend](https://docs.openclaw.ai/gateway/openshell), the
`@openclaw/openshell-sandbox` plugin. There, the OpenClaw Gateway and its
plugins stay on the host, and only tool execution runs in OpenShell. OCE does
not install or configure that plugin. The OCE SandboxDriver runs the whole
dedicated Harness inside the Sandbox, and Kubernetes Compute manages its
lifecycle. Do not combine the two: each sandbox needs a single lifecycle
owner.

## What a Sandbox does not provide

Selecting a Sandbox does not add per-tool authorization or guarantee that every
command is approved before it runs. It also does not replace Namespace network
controls, workload IAM, or credential isolation. Consult
[Agent runtime security](../../reference/security/runtime-isolation.md#selected-sandboxdriver-boundary)
for the current boundaries and
[OpenShell troubleshooting](../../reference/drivers/openshell-sandbox.md#troubleshooting)
for compatibility and admission failures.

## Per-Agent network additions

With a supporting Driver, operators can delegate bounded network additions for
one Agent and enable user editing separately. Use the [Policy denials workflow](agent-sandbox-policy.md)
to inspect observations, review a grant, and confirm application. See the
[policy contract](../../reference/sandbox-policies.md) for authority and limits.
