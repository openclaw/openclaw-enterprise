# Credential Proxy architecture

For requests through Credential Proxy, OpenClaw Control Plane (OCC) decides
which requests an Agent can send and which can carry each credential. The selected
Drivers must enforce both decisions. A request can have network permission
and still have no permission to use a credential.

**[Both bundled Credential Proxies fail enforcement requirements](../reference/drivers/credential-proxy.md#limits).**
The delivery sequence below requires a qualified pair. OCC refuses managed
delivery on the current pairs.

See [how Agent credentials work](credential-proxy.md) for other delivery paths,
including [Gateway startup credentials](../reference/drivers/kubernetes-compute/gateway-credentials.md#embedded-openclaw).

<a id="how-does-the-token-get-there"></a>

## Deploy an Agent with credentials

1. **Select the request.** For API key inference, Compute resolves the
   [provider defaults and overrides](../reference/drivers/kubernetes-compute/model-provider.md)
   for the revision. The Harness integration configures the client
   and its login. The resulting request must fit the Source's provider preset
   or approved Connection Template, even when the operator overrides a default.
   Plugin and Repository integrations supply their own request requirements.
2. **Admit the policy.** OCC checks the deployer's and Agent's permissions,
   the requests allowed for each Source and the applicable Installation limits.
   It saves a [deployment policy](../../packages/contracts/src/deployment-policy.ts)
   in the Agent revision. Each binding names a Source, its consumer and where
   to supply a placeholder. The revision has one network policy and a separate
   injection policy for each binding.
3. **Prepare the target.** Compute prepares the Sandbox. The Worker checks
   authority to deliver each Source through Credential Proxy. The Drivers
   compile the saved rules for the runtime and must reject rules they cannot
   enforce. Recreating permissions from defaults or reachable hosts could
   expose a credential. Startup requires policy and delivery checks for this
   target and a fresh authorization check.
4. **Send a request.** The Harness uses placeholders. TokenService keeps
   custody. Sandbox enforces network access. Credential Proxy configures
   substitution only for requests that match the binding's rule, including
   caller, destination, operation and header. See the
   [current enforcement limits](../reference/drivers/credential-proxy.md#limits).

See the [Driver contract](../reference/drivers/credential-proxy.md) and
[current support](../reference/credential-sources.md#implementation-status).
To change delivery, [trace a binding from admission to the launcher](../contributing/credential-proxy-driver.md).

## Which limits belong to the runtime?

The [managed stock Strands Box preview](../reference/drivers/strands-box.md#use-a-managed-openai-source)
requires a static OpenAI model Source and one Responses route. Check the
[model-only startup path](../../apps/controller/src/drivers/credential-proxy/README.md#strands-box)
as well as deployments with other bindings. They pass different inputs to
the launcher. The shared policy can describe other routes. For example,
[OpenShell supports custom model endpoints](../reference/credential-sources/managed-static.md#custom-openai-compatible-endpoints)
subject to Source approval and transport limits.

Box applies request rules to every process in the Agent. If a grant names one
executable, another process could use the same placeholder on the same route.
Box must reject that grant even if the host and operation match. Allowing the
whole Agent requires separate, explicit authority.

The [proposed Strands model changes](https://github.com/openclaw/openclaw-enterprise/pull/8191)
would support custom Responses endpoints and renewable Codex device login.
The proposal requires an explicit grant for device login. An executable grant
would still be insufficient.

<a id="from-the-user-to-github"></a>
<a id="how-does-openshell-authorize-a-git-request"></a>
<a id="how-does-the-credential-proxy-authorize-a-git-request"></a>

## Authorize a native OpenShell Git request

For Source-backed Git, the operator chooses repositories and Read or Read/write
access. OCC saves those grants with the Agent revision. Agents in the Namespace
can share a GitHub installation token while keeping their own grants. Sandbox
compiles the saved grants into OpenShell Git network rules. Credential Proxy
prepares the token's delivery Provider. Sandbox binds it to the matching rules.

```mermaid
---
config:
  htmlLabels: true
  flowchart:
    nodeSpacing: 20
    rankSpacing: 24
    subGraphTitleMargin:
      top: 8
      bottom: 10
---
flowchart TB
  subgraph Deployment["At deployment"]
    OCC["<b>OCC</b><br/>Saves repository grants"] --> Sandbox["<b>Sandbox</b><br/>Installs Git network rules"]
    TS["<b>TokenService</b><br/>Supplies installation token"] --> Proxy
    Proxy["<b>Credential Proxy</b><br/>Prepares token Provider"] -->|Provider| Sandbox
  end
  subgraph Request["On each Git request"]
    Agent["<b>Agent</b><br/>Sends a Git request"] --> Match{"<b>OpenShell</b><br/>Git rule matches?"}
    Match -->|Yes| Inject["<b>Inject token</b>"] --> GitHub["<b>GitHub</b><br/>Applies repository rules"]
    Match -->|No| Deny["<b>Deny request</b>"]
  end
  Sandbox -->|Installed policy| Match

  classDef state fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  classDef external fill:#F1EDF5,stroke:#A392B1,color:#352847,stroke-width:1px
  classDef condition fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  class OCC state
  class TS,Proxy,Sandbox,Agent,Inject operation
  class GitHub external
  class Match,Deny condition
```

OpenShell decides locally from the installed policy. New Git grants cover
every process in the Sandbox. Earlier revisions keep their saved executable
rules. OpenShell checks the destination, HTTP method, repository path and Git
service query where applicable. A push needs the write rules for
`git-receive-pack`. OpenShell injects the installation token only on a match.
GitHub applies the token's permissions. See the
[native Git flow](../flows/agent-repository-credentials.md#tokenservice-git).
Access to [private issues and pull requests](../reference/repository-credentials/access-levels.md#reading-private-issues-and-pull-requests)
has additional requirements.

## Renew or withdraw delivery

The Proxy chooses how to deliver each Source according to its type and lifetime.
TokenService renews eligible tokens. For example, stock Box can refresh a GitHub
installation token in a running Agent, but the operator must retire the
execution before replacing its static model key. Renewal preserves the
revision's request limits.

With OCC custody, a committed update can still be pending delivery. Retry with
the committed value. With OpenShell custody, the Proxy attaches the Source's
Provider and TokenService updates it there. Withdrawal requires confirmation
that access ended. OpenShell can remove a binding while keeping independent
grants. Stock Box requires retirement to remove retained copies.
See [renewal](../reference/credential-sources.md#request-renewal) and
[withdrawal](../reference/credential-sources/withdrawal.md).

<a id="who-controls-a-generic-api-request-and-its-reply"></a>

## Credential-free requests and retired exchanges

A repository grant authorizes the [public metadata GET](../reference/repository-credentials/access-levels.md#public-repository-metadata)
for every process in that Agent's OpenShell or managed stock Strands Box Sandbox.
This rule needs no Installation network ceiling entry. OCC supplies no credential.
GitHub decides what the caller can read.

The retired legacy credential-egress Driver filtered metadata responses,
authorized each protected send through OCC, and enforced its Git ref and pull
request rules. Branch protection is outside Credential Design 1.0. The independent
[prepared Git broker](../reference/repository-credentials/prepared-native-git.md)
supports exact-ref writes and draft pull requests outside Credential Design 1.0.

<a id="proposed-change-pull-the-git-credential-at-the-supervisor"></a>
<a id="proposed-git-credential-pull"></a>
<a id="what-changes-for-git"></a>

See [Credential Design 1.0](../../specs/rfcs/20261124-credential-design-1-0/index.md)
for the design decisions, including the deferred
[request-time credential pull](../../specs/rfcs/0023-egress-proxy-credential-lifecycle/git-credential-pull.md).
