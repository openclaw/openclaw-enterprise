---
tags: [human_verified]
last_verified: "2026-12-03"
verified_by: stevenlee-oai
---

<a id="why-an-agent-needs-a-credential-proxy"></a>

# How Agent credentials work

[TokenService](../reference/drivers/selection.md#supported-selections) keeps each
managed credential. A **[Credential Source](../reference/credential-sources.md)**
identifies it in a Namespace. For each Source, decide two things.

1. **Which Agents can use it?** Each Agent needs permission to use the Source.
   Several Agents can share a Source and have different access.
2. **Where may the credential go?** For a request from the Agent’s runtime (the
   Harness), the approved destinations and operations determine when the request
   can carry the credential. For a messaging connection, you authorize the
   OpenClaw Gateway itself to receive a copy.

<a id="enroll-and-deploy"></a>

## What you configure

- **[Model](../reference/credential-sources/managed-static.md).** Select the
  Source for model requests, such as an API key or a Codex login.
- **[Plugins](../guides/topics/openclaw-plugins.md).** Connect an account or
  select a Source. Choose which tools the Agent can use.
- **[Git](../reference/repository-credentials/access-levels.md#native-git-delivery).**
  The Harness uses Git as a tool. Configure it separately under repository access.
  Choose a GitHub App Client and Read or Read/write access for each repository.
- **[Channels](../guides/integrations/channels.md).** Select the Sources the
  Gateway needs to send and receive messages.

At deployment, the OpenClaw Control Plane (OCC) finds or creates the Git
installation token Source if needed. It checks the deployer’s and Agent’s
permissions and saves the approved Sources and their uses in the Agent revision.

## How the Agent uses each credential

The **Harness** calls the model and runs tools. Its managed credentials go through
the [Credential Proxy Driver](../reference/drivers/credential-proxy.md). This lets
the Harness use a placeholder while the service receives the credential.
[Sandbox network policy](../reference/sandbox-policies.md) decides which requests
can leave. Credential Proxy sets up the rules for adding a credential to an
allowed request.

The **OpenClaw Gateway** connects to messaging services outside that request path.
When you [bind a Source](../reference/configuration/secrets.md#secret-bindings) to
the Gateway, the [Compute Driver](../reference/drivers/compute.md) delivers a
usable copy at startup. Credential Proxy rules cannot restrict that copy.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 15px
    lineColor: "#657483"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 24
    rankSpacing: 28
---
flowchart TB
  S["<b>Agent revision</b><br/>Approved Sources and uses"]
  S -->|For Harness requests| P["<b>Credential Proxy Driver</b><br/>Sets up request rules"]
  S -->|For Gateway startup| C["<b>Compute Driver</b><br/>Prepares a copy"]
  P -->|Add the credential| R["<b>Matching request</b><br/>Sent to the service"]
  C -->|Deliver at startup| G["<b>OpenClaw Gateway</b><br/>Holds the credential"]
  classDef record fill:#EDF3F8,stroke:#8EA5BA,color:#23394D,stroke-width:1px
  classDef operation fill:#EAF4F1,stroke:#83A8A0,color:#21413B,stroke-width:1px
  classDef recipient fill:#F1EDF5,stroke:#A392B1,color:#352847,stroke-width:1px
  class S record
  class P,C operation
  class R,G recipient
```

<a id="which-checks-does-openshell-provide"></a>
<a id="which-path-checks-the-request"></a>

### Example 1. A Git push through OpenShell

An Agent has Read access to `acme/docs` and Read/write access to `acme/site`.
OpenShell checks the deployed rules locally, without calling OCC. It blocks a
push to `acme/docs` and adds the token to a push to `acme/site`. GitHub still
checks permissions and branch rules.

### Example 2. A Slack connection at startup

For Slack Socket Mode, select two ready static Sources. With OpenShell custody,
[configure operator access](../reference/drivers/kubernetes-compute/gateway-credentials.md#openshell-operator-access).
Kubernetes gives the dedicated Gateway the app token to connect and the bot token
to reply. To let the Harness call Slack tools, configure the Slack Plugin
separately.

<a id="send-renew-and-withdraw"></a>

## When to redeploy

TokenService can renew eligible tokens. You replace static credentials yourself.
In either case, rotation changes the value and preserves the Agent’s saved rules.

- **Credential Proxy.** On runtimes that support live updates, the Proxy can
  update the delivery copy for a running Agent (push).
  [Pulling the credential on demand](../../specs/rfcs/20261124-credential-design-1-0/token-service-instance-and-updates.md#notify-the-proxy-when-a-credential-changes)
  is planned. If the runtime reads the value only at startup,
  [deploy a new revision](../reference/drivers/strands-box.md#rotation-and-retirement-limits).
- **Gateway.** The Compute Driver needs a
  [new Agent revision](../reference/drivers/kubernetes-compute/gateway-credentials.md)
  to deliver the replacement. Restarting a Pod for the same revision reuses the
  old copy.

**Deploy a new revision on either path when you switch Sources or change the
approved requests.** To end access sooner, withdraw the binding and confirm
removal, or stop the Agent. If a credential leaks, revoke it at the issuer.

<a id="read-further"></a>
<a id="read-one-repositorys-identity"></a>
<a id="read-one-repository-s-identity"></a>

## Follow the credential through the system

See [setup](../guides/credential-proxy.md),
[supported configurations](../reference/credential-sources.md#implementation-status),
[rotation](../guides/deploy/credential-lifecycle.md),
[withdrawal](../reference/credential-sources/withdrawal.md) and the
[design RFC](../../specs/rfcs/20261124-credential-design-1-0/index.md).
[Credential Proxy architecture](credential-proxy-architecture.md) covers request checks,
including [public repository metadata](../reference/repository-credentials/access-levels.md#public-repository-metadata).

[Direct model authentication](../reference/harness-execution.md#harness-authentication)
is a separate option that gives the Harness the credential itself.
