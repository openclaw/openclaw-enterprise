---
created: "2026-10-06"
updated: 2026-12-16
last_updated_session: authoring-run/c9cc5bcd-8195-4379-93cc-ecaa06067f15
---

# Agent channel callback flow

## Overview

Microsoft Teams delivers an authenticated activity to an Agent-specific public
callback. The Kubernetes Compute Driver exposes the serving Gateway's native
Teams handler on the shared public listener; the SDK validates the Microsoft token
and the native channel policy decides whether the sender may invoke the Agent.
Remote attachment downloads use the Gateway's managed Envoy listener; native
media admission and credential forwarding remain separate checks.
Slack Socket Mode uses an outbound connection and does not enter this flow.

## Entry Points

- Deployment reconciliation: `apps/controller/src/drivers/compute/kubernetes/index.ts:reconcileGatewayRoute`.
- Public request: POST `/namespaces/<namespace-id>/agents/<agent-id>/channels/msteams`.
- Native handler: pinned OpenClaw `extensions/msteams/src/monitor.ts:monitorMSTeamsProvider`.
- Prerequisites: Dedicated runtime, admitted Credential Source bindings, managed channel egress,
  a `channels` hostname on the shared public listener, and an installed Microsoft bot app.

## Flow

```mermaid
graph TD
  I["Deploy request"] --> O["OCC checks bot credentials with Microsoft"]
  O -->|"Refused or unavailable"| E
  O -->|"Accepted"| V["Compute checks channel prerequisites"]
  V -->|"Missing callback routing"| E["Refuse before deployment work"]
  V -->|"Admitted"| D
  D["Serving Gateway Deployment"] --> R["Compute-owned exact callback route"]
  M["Microsoft activity and bearer token"] --> L["Public channels HTTPS listener"]
  L --> R
  R --> H["Strip OCE headers and rewrite to /api/messages"]
  H --> S["Native Teams SDK validates Microsoft JWT"]
  S -->|"Invalid token"| X["Reject request"]
  S -->|"Authenticated"| P["Native sender and channel policies"]
  P -->|"Permitted"| F["Native attachment preparation"]
  F -->|"No remote media"| A["Agent execution and native Teams reply"]
  F -->|"Remote media admitted"| Q["Native guarded fetch through the Teams Envoy listener"]
  Q -->|"Allowed"| B["Fetch bytes over TLS"]
  Q -->|"Denied or timed out"| N["Native attachment failure handling"]
  B --> A
  N --> A
  D -->|"Stopped or deleted"| C["Remove callback route and policy"]
```

## Execution Trace

### 1. Admit runtime prerequisites and credentials

`packages/occ/src/deployment-channels.ts:validatePreparedChannels` resolves the bound
Credential Source and requests credential validation before queuing deployment.
`apps/controller/src/drivers/channel/teams.ts:validateCredentials` requests a Bot
Connector token through the managed OCC listener. OCC refuses rejected or
unavailable credentials and leaves the serving revision in place. Draft saves
do not make the OAuth request.

`apps/controller/src/drivers/channel/teams.ts:publicCallbackPath` declares the
Teams callback: the `/api/messages` handler on the Gateway's main port. It
refuses native Teams accounts, a webhook path other than `/api/messages`, a
legacy webhook listener, a cloud or service URL other than Public, federated
authentication, and app or tenant IDs that are not literal GUIDs.
It checks sender lists and Team and channel keys for stable IDs or an explicit
`*`. It rejects `dangerouslyAllowNameMatching: true` because the native
plugin could match a sender's display name to a saved ID.
`apps/controller/src/drivers/compute/kubernetes/channel-callbacks.ts:resolveChannelCallbacks`
calls it for each enabled provider at Configuration save, deployment admission
and preparation, and refuses an overlapping native hook, included
configuration and the debug command. `index.ts:enabledChannels` uses
`enabledChannelProviders` and `requireChannelTopology` to require a Dedicated
workload and managed egress. Admission also requires managed mode and a
`channels` public domain, before the worker can stop a predecessor.
`validateChannelSecretBindings` requires matching admitted Credential Source
bindings. `deployment` projects the per-revision channel Secret only into the
Gateway.
`index.ts:validateConfigurationContent` calls
`configuration-rules.ts:requireChannelProxyEnvironment` only when at least one
provider is enabled. It normalizes keys in `env` and `env.vars` as OpenClaw
does before rejecting proxy overrides.
The error names the original key. After the worker verifies the revision's Envoy
binding, `deployment` sets `HTTPS_PROXY` and `NODE_USE_ENV_PROXY=1` on every
channel Gateway, because a client such as the Teams SDK follows only Node's
process-wide proxy.
`NO_PROXY` names loopback and the exact hosts of the Compute-assigned Harness
and peer status URLs, so Envoy carries only provider traffic.
`OPENCLAW_PROXY_ACTIVE=1` delegates guarded-fetch address selection to Envoy
while native media and credential checks stay in place. When the Agent selects
an [upstream proxy](../reference/agents/network-proxy.md), Envoy forwards the
admitted CONNECT to it and the proxy performs the final-address check.

### 2. Reconcile the serving revision's callback

After activation checks,
`apps/controller/src/drivers/compute/kubernetes/index.ts:reconcileGatewayRoute`
publishes one HTTPRoute for the Agent on the shared public listener, on the
`channels` hostname, with a route-specific SecurityPolicy. Each rule matches an
exact POST at the Agent and provider path and rewrites it to the path that the
Driver declared. The SecurityPolicy replaces inherited OCE API-key
authentication. The header filter keeps the Microsoft Authorization header and
removes OCE identity, scopes, cookies, API keys and Tailscale headers. Other
methods and paths have no callback route. See
[callback ingress](../reference/drivers/channel.md#callback-ingress).

### 3. Authenticate and process the activity

The [pinned native monitor](https://github.com/openclaw/openclaw/blob/bdc11ab2ebbeea4013b458ac6cdb1190ffc416ca/extensions/msteams/src/monitor.ts)
`extensions/msteams/src/monitor.ts:monitorMSTeamsProvider` registers
`/api/messages` with plugin authentication. Its Express adapter and
Microsoft Teams SDK reject unauthenticated activities before Agent execution.
Native personal/group policies and mention rules then gate execution. The plugin
sends the response using its admitted app credentials through provider egress.

### 4. Fetch remote attachment bytes

The [pinned native attachment downloader](https://github.com/openclaw/openclaw/blob/bdc11ab2ebbeea4013b458ac6cdb1190ffc416ca/extensions/msteams/src/attachments/download.ts)
`extensions/msteams/src/attachments/download.ts:downloadMSTeamsAttachments` retains its media-host admission,
redirect and authentication-header policy. Its guarded fetch uses the Gateway's
managed Envoy listener. `apps/controller/src/drivers/channel/teams.ts:TeamsChannelDriver.enableRouting`
declares the exact messaging hosts and the Installation's optional storage hosts.
Envoy admits only declared CONNECT targets. Without an upstream proxy, it
rejects nonpublic or excluded final addresses; with one, the proxy owns that check.
Provider TLS stays inside the tunnel. Each redirect needs its own permitted
destination. The native plugin independently controls bearer-token forwarding.

### 5. Revoke the endpoint

`apps/controller/src/drivers/compute/kubernetes/index.ts:reconcileGatewayRoute`
deletes the callback HTTPRoute, then its SecurityPolicy, when the serving
Gateway has no Teams annotation or channel routing is absent, whichever revision
published them. `deleteGatewayUnauthenticatedRoutes` removes the HTTPRoute before
its SecurityPolicy during stop/delete, using observed revision, UID, and resource
version preconditions. Retiring a failed candidate cannot delete a route owned
by the serving revision.

## Debugging and Verification

- Inspect the Agent's `gateway-<agent-hash>-msteams` HTTPRoute and SecurityPolicy,
  serving revision annotations, and Envoy listener acceptance.
- [Teams verification](../testing/teams.md) distinguishes native SDK rejection,
  Console persistence, simulated UI evidence, and the scope of live Teams checks.
- Check Gateway logs for native channel initialization and policy refusals.
  Saved Credential Source bindings alone do not establish working Microsoft credentials.
- For attachment failures, inspect native media/redirect admission and the
  proxy's exact destination policy separately. Do not log signed download URLs
  or bearer tokens.

## Related docs

- [Teams setup](../guides/integrations/teams.md)
- [Managed channel egress](../reference/drivers/kubernetes-compute/channel-egress.md)
- [Credential Sources](../reference/credential-sources.md)
- [Agent channel directory](agent-channel-directory.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-16 18:16: Update the Teams monitor and attachment references to the current runtime. (authoring-run/c9cc5bcd-8195-4379-93cc-ecaa06067f15 - bd580b05899a31fc989aea58db6d6707bd42f302)

- 2026-12-16 07:29: Explain why the Driver rejects sender name matching. (authoring-run/4323c6c7-913b-40d3-96f5-b51051adfeab - eff3cc7730d21c1b70efa0837152b5db93168c67)

- 2026-12-15 20:06: Limit the proxy check to Configurations with enabled channels. (authoring-run/4018aedb-99f9-4a48-b27a-39fea966041f - 0253d0483fe97d81cece7a502c28fd261dc4d7a3)

- 2026-12-15 14:36: Trace Teams access checks at save and deployment. (authoring-run/91897e9a-4d68-4a09-81d0-6b5a03a9b4bd - 9c113472cb6c6f1f51771001fe1bec2d4817fcab)

- 2026-12-12 18:58: Trace sender ID validation and proxy key normalization. (authoring-run/22b295aa-7f00-4ec4-a727-2d876aa69de4 - ab549e23ea79d8de1b8cba482a71264cd66cef93)

- 2026-12-01 13:56: Describe Teams settings as Configuration content rules and the callback as a gateway route kind in the accompanying change. (authoring-run/73c36b07-2b3a-4d6d-a57f-7761247d7d17 - ea03f80785e471a47439ff284a452432a88a4fae)

- 2026-11-21 10:29: Document Microsoft Teams credential refusal before deployment. (authoring-run/a12fb922-8253-47eb-99b7-937292ecd93a - 0fe994ad187a0b59dc0107279d24284697776d1d)

- 2026-11-20 00:40: Describe Teams callbacks and guarded media with managed Envoy egress. (authoring-run/54a714d8-60c2-4824-b3a2-2fbd2b090ead - e88dc5883143e5fe39cffb0199ae5c0bac147cb7)

- 2026-11-05 03:21: Document early channel prerequisite refusal before deployment work in the accompanying change. (authoring-run/d608e15a-be6e-41e1-8b09-5470f5abc4bc - 24ce51f702664d3f3fc450bb9b1b7c563664e267)

- 2026-11-05 00:21: Refresh callback, provider transport, and typed Console owners against pinned upstream. (authoring-run/eb325c8c-65eb-4385-a7c0-21c2839e6da6 - 93c1dc4f24b9f544b26a451b71a0cfeff34be4fc)

- 2026-10-15 13:12: Document reviewed proxy delegation and exact Teams storage destinations (authoring-run/d5112085-b889-44de-a3c9-3fc6420c77cb - 339aa5d26f4c)
- 2026-10-10 22:48: Preserve the native Teams default callback path during deployment admission (authoring-run/4c4cf7ac-5025-4ac6-9cb5-1ae3fcc217a9 - a2f7ad762117)
- 2026-10-06 16:42: Documented the source-backed Teams callback path (codex/authoring-run/5ef92e66-9d7a-4101-a43a-59a23d70ef72 - 447c387b63c1)
