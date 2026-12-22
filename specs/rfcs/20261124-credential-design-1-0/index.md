---
status: Proposed
implementation_status: Partially implemented
author: stevenlee-oai
tags: [human_verified]
last_verified: "2026-12-03"
verified_by: stevenlee-oai
---

# Credential Design 1.0

**RFC-20261124-credential-design-1-0** ·
[Original proposal #7223](https://github.com/openclaw/openclaw-enterprise/pull/7223) · Created
2026-11-24 · Reviewed by [@stevenlee-oai](https://github.com/stevenlee-oai)

Agents call external services to run models and use tools. We want to control which requests an
Agent can send and which credentials it can use on each request.

Suppose a tool needs to read reports. The account’s API key allows both reading and deleting
reports. We can allow `GET /reports` on one host, block `DELETE`, and add the key only to the
approved request. The tool can read reports without getting a copy of the key.

For each managed credential, we need to answer three questions.

1. **Who holds and renews it?** TokenService keeps the credential and renews tokens when possible.
2. **Which Agents can use it, and for what?** The OpenClaw Control Plane (OCC) checks the operator’s
   choices and records the permitted uses for each Agent.
3. **Where does the credential go?** For model and tool calls, Credential Proxy adds it to approved
   requests. When the operator selects app and bot tokens for a Slack Channel, the OpenClaw Gateway
   receives a copy of each at startup.

<a id="credential-resources-and-ownership"></a>

## How do we describe a connection?

For the reporting tool, we need to know which requests may carry a key and which key to use. With
OAuth, we also register an application and ask each user to grant it access. OCC keeps these choices
separate so people can reuse the same setup with their own accounts.

A **[Connection Template](../../../docs/reference/connection-templates.md)** describes how to
connect to a service and where we may send its credential. Administrators can set up a Template in
three ways.

- **Static key.** List the requests that may carry the key, such as `GET /reports` on
  `reports.example.com` over HTTPS.
- **Manual OAuth.** Specify the issuer, sign-in and token URLs, permissions to request, and API
  destinations that may receive the access token.
- **OAuth with MCP discovery.** Enter the MCP server URL. OCC discovers the sign-in settings. The
  administrator can limit the permissions users request. Only requests to that server endpoint may
  carry the access token.

In 1.0, we keep these settings together so an administrator can review them in one Template. OCC
checks the current destinations when it deploys an Agent. For OAuth, TokenService uses the settings
saved at consent to renew tokens. We could split the Template if several teams need to share sign-in
and renewal settings while each manages its own allowed destinations.

Some integrations define the connection settings in code. For example, the
[OpenAI preset](../../../docs/reference/credential-sources/managed-static.md) defines which requests
may carry the API key, so the operator can skip creating a Template.

A **[Credential Client](../../../docs/reference/connection-templates.md#register-a-client)**
describes how a registered application identifies itself to the issuer and requests tokens.
TokenService holds any secret the application needs, such as an OAuth client secret or a GitHub App
private key. Static API keys need no Client.

When someone connects an account, they choose an OAuth Template and a
[compatible OAuth Client](oauth-client-associations.md) for the same issuer. For example, two teams
can use different Google Clients with the same Calendar Template. Each team can reuse its Client
with a Drive Template.

A **[Credential Source](../../../docs/reference/credential-sources.md)** gives a credential a stable
ID. The [GitHub discovery amendment](../20261203-github-app-discovery.md#driver-contracts)
uses the Client as the parent for OAuth and GitHub in 1.0. It replaces the [earlier proposal](https://github.com/openclaw/openclaw-enterprise/blob/266624654763937fb1eb479f470a1977ca88aa3f/specs/rfcs/20261124-credential-design-1-0/index.md#L71-L87)
to give the application secret a separate Source.

- For the reporting tool, the Source identifies the API key the operator supplied.
- For OAuth with a registered Client, each connected account has a Source for its access token
  and any refresh token. It refers to the Client even if the application has no client secret.
- For GitHub, the installation-token Source refers to the Client that holds the App key.

An operator can grant an Agent access to the account or installation Source in its Namespace. The
grant stays in place when TokenService renews the token. It gives the Agent no access to the
application’s secret.

## Who owns the credential?

OCC controls access to each Source. The Installation selects one **TokenService Driver** to manage
the credentials behind those Sources. The selected implementation decides how to store them and how
to obtain and renew tokens with each issuer.

For example, the built-in OCC TokenService uses the
**[Secret Driver](../../../docs/reference/drivers/secret.md)** for private storage. When several
Agents share an OAuth Source, TokenService keeps the refresh token and renews the access token for
all of them.

<a id="from-enrollment-to-an-agent-revision"></a>

<a id="examples"></a>

## How does an Agent get access?

Each Agent needs permission to use a Source. At deployment, OCC saves a list of **bindings** in the
**Agent revision**. Each Proxy binding pairs a Source with the requests that may carry its
credential.

Consider the reporting tool.

1. An operator selects the administrator’s Template and supplies the API key. TokenService creates a
   Source in the team’s Namespace.
2. The operator enables the tool and selects that Source for the Agent. The
   [Plugin Driver](../../../docs/reference/drivers/plugin.md) describes two requests, `GET /reports`
   and a public health check, `GET /status`.
3. OCC checks both requests against the Installation’s limits. It uses the
   [IAM Driver](../../../docs/reference/drivers/iam.md) to check that the operator and Agent may use
   the Source. Only the report read needs the key. OCC checks that request against the Template and
   saves it in the binding.

Model and Git bindings go on the same list. A model uses the selected Source within the limits of a
preset or Template. For Git, the operator chooses a GitHub App Client and read-only or read/write
access per repository. OCC finds or creates the matching installation token Source.

<a id="make-a-credentialed-request"></a>

## How does the runtime enforce those rules?

The [Sandbox Driver](../../../docs/reference/drivers/sandbox.md) enforces the **network policy**. It
determines which requests can leave. The
[Credential Proxy Driver](../../../docs/reference/drivers/credential-proxy.md) configures each
binding’s **injection policy**. It determines which requests may carry the credential and in which
header.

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
    nodeSpacing: 26
    rankSpacing: 26
    padding: 10
---
flowchart TB
  A["<b>Agent settings</b><br/>Report tool and Source"]
  C["<b>Access limits</b><br/>Permissions, Template<br/>and Installation rules"]
  R["<b>OCC</b><br/>Saves the approved binding<br/>in the Agent revision"]
  T["<b>TokenService</b><br/>Keeps the API key"]
  S["<b>Sandbox</b><br/>Limits outgoing requests"]
  P["<b>Credential Proxy</b><br/>Adds the key to<br/>matching requests"]
  A --> R
  C --> R
  R -->|Network policy| S
  R -->|Injection policy| P
  T -->|Supplies the key| P
  classDef record fill:#EDF3F8,stroke:#8EA5BA,color:#23394D,stroke-width:1px
  classDef operation fill:#EAF4F1,stroke:#83A8A0,color:#21413B,stroke-width:1px
  class A,C record
  class R,T,S,P operation
  linkStyle default stroke:#64748B,stroke-width:1px
```

<a id="prepare-and-start-the-agent"></a>

The [Compute Driver](../../../docs/reference/drivers/compute.md) prepares an idle Sandbox. The OCC
Worker configures the Proxy for that Sandbox. Once Compute confirms that the policies and
credentials are ready, the Worker rechecks permissions and authorizes startup. If the Drivers cannot
enforce a required rule, the Agent cannot start.

The **Harness** runs tools and calls the model. For `GET /reports`, the tool puts a placeholder in
the authorization header. In OpenShell, the supervisor checks both policies and substitutes the key
locally, without calling OCC.

```mermaid
---
config:
  theme: base
  sequence:
    mirrorActors: false
    actorMargin: 44
    messageMargin: 23
  themeVariables:
    actorBkg: "#EDF3F8"
    actorBorder: "#8EA5BA"
    actorTextColor: "#23394D"
    signalColor: "#344054"
    signalTextColor: "#344054"
---
sequenceDiagram
    participant H as Agent tool
    participant S as OpenShell supervisor
    participant U as Reporting service
    H->>S: GET /status
    S->>U: Send without a key
    H->>S: GET /reports
    S->>U: Add the key and send
    H->>S: DELETE /reports
    S->>H: Refuse locally
```

Rules can restrict the calling program, host, port, HTTP method, and path. If one endpoint accepts
several actions in the request body, a path rule cannot distinguish them. The service enforces the
credential’s permissions. For supported MCP connections, the Proxy can also restrict methods and
tools.

## When does a component need the credential itself?

The **OpenClaw Gateway** needs Slack’s app token to connect and its bot token to reply. Selecting
those Sources for the Slack Channel authorizes Compute to deliver both tokens at startup.

We must trust the Gateway with its copies because Proxy rules cannot restrict their use. To let the
Harness call Slack tools, the operator configures a Plugin connection separately.

<a id="shared-git-policy"></a>

## What can Agents share?

**The same setup, with separate accounts.** People can sign in through the same OAuth Template and
Client. Each connection gets a Source. It records the permissions the issuer granted, which can
exceed those requested. TokenService renews using the original consent settings.

<a id="github-installation-renewal-and-retirement-amendment"></a>

**The same GitHub installation token.** Two Agents that only read `acme/site` can share a Source.
An Agent that also pushes to that repository needs a separate token.

**File-based setup.** The registry names one GitHub App and installation. The selected TokenService Driver
exposes the App ID and exact installation token URL for Client registration. The administrator
reviews both in the Console and supplies the signing key. OCC saves the configured URL on the
Client. Rotation preserves that approval. Register a new Client if the installation changes.

**[Proposed Console setup](../20261203-github-app-discovery.md).** OCC lists the App’s GitHub
installations during registration and refreshes repositories on demand. An administrator can
approve several installations for one Client. Each Agent revision uses one Client and one
installation. All selected repositories must use the same permissions. The same sharing rules apply.

At deployment, OCC selects the minimum token permissions for the approved operations. GitHub
applies those permissions to every repository on the token. With file-based Git, an Agent can
read one repository and write to another. Its Sandbox must still block pushes to the first repository.

OCC can reuse a ready Source in the same Namespace and TokenService instance. The person or service
deploying the Agent needs `operate` permission on that Source. The Client, App, installation,
repositories and token permissions must all match. When the scope changes, OCC finds or creates a
matching Source. Other Agents keep the original scope.

<a id="refresh-retry-and-withdraw"></a>

## When do we need a new deployment?

A GitHub installation token typically lasts an hour. Each Agent’s repository grant lasts until
withdrawal or its own deadline. On runtimes that support live updates, we can renew a token or
replace a key while the Agent runs.

With **OCC TokenService**, OCC saves the replacement and notifies the Proxy. If delivery fails, an
old copy may remain in use. Operators can
[retry delivery](../../../docs/reference/credential-sources.md#retry-credential-delivery) with the
saved value. OCC automatically retries recorded Git delivery failures.

With **[OpenShell TokenService](../../../docs/reference/credential-sources/openshell.md#github-app-custody)**,
OCC configures a Provider with the repository IDs and permissions. The Gateway uses the App key in
a Workspace Secret to obtain and renew the token. It can renew while the OCC API is down. The Workspace
Secret allows renewal only at the URL saved on the Client.

<a id="template-policy-changes"></a>

The following changes require a new revision.

- **Switch Sources or change the rules.** Editing a Template leaves running Agents unchanged. For
  example, adding `POST /reports` lets an operator deploy a tool that creates reports. Removing a
  destination also takes effect on redeployment.
- **Replace a Gateway token.** Compute reads the new value for the new revision. Restarting a
  Kubernetes Pod reuses the running revision’s copy.

When replacing an active managed deployment, wait for **Stop** to finish before deploying the new
revision.

## How do we end access?

To end one Agent’s access before redeployment,
[withdraw its binding](../../../docs/reference/credential-sources/withdrawal.md). Remove the
selection from future deployments too. **Wait for confirmation.** An installed copy can still work
while withdrawal is pending. Some runtimes require Stop. Compute must stop a running Gateway before
removing its copy.

Stopping an Agent leaves other Agents’ grants in place. Delete manually enrolled Sources explicitly
after removing references that block deletion.

For either TokenService, OCC tracks the GitHub Sources it creates at deployment. Once the deployment
window ends, OCC waits for outstanding work and the last blocking reference to clear. It then asks
the owning Driver to retire the Source. OCC retries failed cleanup and keeps the shared Client.

**If a credential leaks, revoke it at the issuer.** Withdrawal cannot invalidate a copy someone
already has.

See [current Driver support](../../../docs/reference/credential-sources.md#implementation-status)
for available configurations. The decision records below explain the design in detail.

<a id="10-scope-and-tradeoffs"></a>

<a id="detailed-decisions"></a>

## Implementation limits and decision records

**Client scope and consent.** Both TokenService Drivers support public OAuth
Clients at Installation and Namespace scope. [Registration scopes](oauth-client-associations.md#secret-scope-and-custody)
for confidential Clients and GitHub Apps depend on where the Driver can store secrets.
A Namespace can use an Installation Client or its own. A Source stays with its original TokenService instance. OAuth
renewal can preserve or narrow the original grant. Changing issuers requires new consent.

**Models and Plugins.** Codex supports device login and a
[personal access token](../../../docs/reference/credential-sources.md#use-a-codex-pat-source),
including one issued through a
[ChatGPT ServiceAccount](../../../docs/reference/service-accounts.md#account-and-credential-lifecycle).
A Plugin can use a static key or an OAuth grant. To use several accounts, the Plugin must choose the
right one for each call.

**Git.**
[Native OpenShell Git](../../../docs/reference/repository-credentials/access-levels.md#native-git-delivery)
supports Dedicated Codex and Dedicated OpenClaw on Kubernetes Compute. Dedicated OpenClaw requires
service mode.
[Pull request creation](../../../docs/reference/repository-credentials/access-levels.md#pull-request-creation)
requires Write on the target, at least Read on every repository covered by the token, and permission
from the App, Namespace policy, and token. Independent network access to public metadata can survive
withdrawal of a Git binding.

**Enforcement.** The revision has one `NetworkAccessPolicy` and a `CredentialInjectionPolicy` per
Proxy binding.

**OpenShell selection.** The [custody amendment](openshell-custody.md) proposes selecting
OpenShell TokenService without a Sandbox for static Gateway delivery. Native Provider attachment
still requires the matching OpenShell Sandbox and Credential Proxy. In either Installation mode,
keep Kubernetes Compute, one fixed, authenticated TLS Gateway and
[exclusive Workspace ownership](client-custody-receipts.md#who-can-write-to-an-openshell-workspace).
The Gateway accepts some writes by name. Another administrator could replace a resource after
OCC checks its identity.

**Delivery.** With OCC TokenService, the Proxy retires its copies after the last binding detaches.
With OpenShell TokenService, the Proxy attaches the
[existing Provider](../../../docs/reference/credential-sources/openshell.md),
which stays until Source deletion. Shared Git delivery can pause until a withdrawal finishes. A
[dedicated Kubernetes Gateway](../../../docs/reference/drivers/kubernetes-compute/gateway-credentials.md)
can receive ready static Sources from either TokenService with the required read access.
The Installation [selects the Proxy explicitly](worker-credential-configuration.md#amendment-configure-credential-proxy-explicitly).
Fetching credentials on each request remains future work.

**History.** This RFC consolidates changes to
[RFC-0023](../0023-egress-proxy-credential-lifecycle/index.md) and
[RFC-0027](../0027-agent-oauth-connections/index.md). The former Credential Gateway and Credential
Refresh Drivers are retired. The
[legacy credential egress proxy](../../../docs/reference/drivers/credential-proxy.md#legacy-protected-egress)
is also retired. Its protected exchanges and the separate
[prepared Git broker](../../../docs/reference/repository-credentials/prepared-native-git.md) are
outside 1.0. The records below preserve earlier decisions and proposals. The GitHub sharing,
renewal and retirement rules above supersede the earlier cutover rules. Earlier proposals applied
Template edits to running Agents. This design keeps each revision’s approved rules.

- **Ownership.** [TokenService cutover contract](tokenservice-cutover-contract.md),
  [Installation ownership and delivery](installation-credential-ownership.md),
  [Source registration and lifecycle](credential-source-ownership.md),
  [TokenService identity and updates](token-service-instance-and-updates.md).
- **Templates.** [One destination format](template-destinations.md), implemented in [#8933](https://github.com/openclaw/openclaw-enterprise/pull/8933). See [Connection Templates](../../../docs/reference/connection-templates.md).
- **Clients.** [Registration and storage](client-registration-and-custody.md),
  [Client secret identity and recovery](client-custody-receipts.md),
  [consent](oauth-client-associations.md),
  [scopes and renewal](../0027-agent-oauth-connections/contracts.md#client-authentication-and-account-custody),
  [endpoint authority](../20261125-oauth-endpoint-authority.md),
  [allowed token URLs](../20261201-oauth-client-token-urls.md),
  [OAuth JWT Bearer grants](jwt-bearer-grants.md). [#8906](https://github.com/openclaw/openclaw-enterprise/pull/8906) implements [JWT Bearer Templates](../../../docs/reference/credential-sources/jwt-bearer.md). [Enrollment](https://github.com/openclaw/openclaw-enterprise/pull/8922) remains open.
- **Deployment.** [Worker preparation and activation](worker-credential-configuration.md),
  [proposed Credential Proxy contract changes](credential-proxy-contract.md),
  [optional Plugin Source withdrawal](worker-credential-configuration.md#amendment-continue-without-a-withdrawn-optional-plugin-source),
  [Gateway startup credentials](../20261125-gateway-startup-credentials.md),
  [credential headers for approved requests](generic-credential-presentations.md),
  [proposed Anthropic preset for Dedicated OpenClaw](anthropic-model-preset.md).
- **Codex and Plugins.** [Codex device login and account projection](codex-device-login.md),
  [hosted plugin request authority](hosted-plugin-requests.md),
  [PAT and ServiceAccount implementation](https://github.com/openclaw/openclaw-enterprise/pull/7224).
- **Git.** [Shared GitHub App tokens and Agent repository access](github-app-template-policy.md),
  [grant lifetime](https://github.com/openclaw/openclaw-enterprise/blob/1284f025f8f951a4c03a97ba3dd1785ffff96fd5/specs/rfcs/20261124-credential-cutover-pat-and-native-git/index.md#lifetime-of-source-backed-repository-policy),
  [Dedicated OpenClaw Git](../20261124-credential-cutover-pat-and-native-git/index.md),
  [pull request creation](../20261126-native-github-pr-publication.md),
  [earlier protected metadata proposal](tokenservice-cutover-contract.md#proposed-change-to-protected-github-metadata).
