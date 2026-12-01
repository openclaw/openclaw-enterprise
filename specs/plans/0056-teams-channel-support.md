---
rfc: ../rfcs/20261120-channel-provider-drivers.md
---

# Implementation plan: Teams channel support

- **ID:** TASK-0056
- **Delivery status:** In progress
- **Owner:** Kubernetes Compute Driver, native OpenClaw runtime packaging, and console channel editors
- **Authority:** [Platform design](../../docs/design.md), existing Compute-owned gateway routing and Credential Source delivery
- **RFCs:** [per-Agent channel egress](../rfcs/20261118-channel-egress.md), [per-provider Channel Drivers](../rfcs/20261120-channel-provider-drivers.md)
- **Source baseline:** `447c387b63c1b781fec03655f06c318caeb91e36`

## Outcome and scope

A Dedicated Agent can receive Microsoft Teams personal messages and mentions in
selected channels, then reply through the bundled native plugin. OCE exposes
essential access controls and an app-password Credential Source picker
alongside Slack.
The Kubernetes Compute Driver owns the exact callback route, serving-revision
ownership, provider-only authentication override, and cleanup. OCC installs
one Channel Driver per provider, as
[RFC-20261120-channel-provider-drivers](../rfcs/20261120-channel-provider-drivers.md)
proposes; the Teams Driver owns Team-scoped directory lookup and its
attachment storage hosts.

This implementation targets Microsoft Public cloud and password-based bot
credentials. SSO, sovereign clouds, federated credentials, and Teams approvers
are deferred. Existing Slack behavior
and the OpenClaw source pin stay in scope for regression verification.

## Delivery and proof

- Bundle `msteams` and its locked dependencies using the same source assembly
  as Slack. Verify plugin discovery and actual SDK callback token rejection in
  the runtime-image integration suite.
- Extend the existing gateway-routing primitive with a separate callback
  listener and exact POST route. Preserve Microsoft Authorization while removing
  OCE administrative headers. Follow the serving Deployment's revision marker
  and remove callback resources during disable, stop, and deletion.
- Declare Microsoft Public cloud destinations through the Teams Channel Driver
  for [managed channel egress](../rfcs/20261118-channel-egress.md). Teams
  Gateways get their own Envoy listener; OCC directory requests use the
  reserved OCC listener. Verify rejected destinations and retained Slack
  tunnels. Earlier drafts extended a Slack proxy that the platform later removed.
- Add the Teams editor through the shared channel save transaction and
  Credential Source binding. Exercise persistence through the real development
  API and inspect rebuilt Storybook states with screenshots and a short video.
- Update the [operator guide](../../docs/guides/integrations/teams.md), current
  configuration references, [flow](../../docs/flows/agent-channel-ingress.md), and
  [verification boundary](../../docs/testing/teams.md).

Full delivery requires live Teams messages and real public Envoy ingress,
including denied requests and lifecycle cutover/cleanup. A missing test tenant
or public endpoint leaves those checks pending and keeps the PR in draft.
Synthetic SDK rejection and fixture Kubernetes tests cannot replace that proof.

## Current refresh and admission repair (2026-11-05)

The refresh onto `b891554203643c769f19d71860d03382bb9717bc` retains the typed
Console owners, serving-revision routing and current runtime source pin.

The follow-up checks Teams callback routing at deployment admission, before a
worker can stop a predecessor. Draft save remains allowed. The existing native
channel Compute case fails before this repair with a missing expected exception;
the full repaired Compute suite passes 405/405 without skips. The supported real
PostgreSQL/K3d provisioning file passes 2/2 without skips, including refusal of
Teams with missing Installation callback routing through the actual API's
409 conflict contract, before provisioning admission. Its public message is
intentionally generic. The initial assertion expected a private Driver diagnostic
and was corrected to the existing public contract.

An attempted additional callback-Pod case lacked Gateway API/Envoy CRDs in this
fixture lane and was removed in favor of extending the existing supported case.
These results do not prove live public callback delivery or preservation of a
serving callback Pod in this PR's fixture run.

Initial refresh evidence remains recorded in the PR: actual Chromium/WebKit
channel browser checks 41/41; directory/runtime assets 26/26; API compatibility
2/2; native image build checks 35 plus 99 Control UI cases and both type graphs;
selected native Teams SDK rejection/guarded-media checks 2/2. The broad
Compute/proxy/Helm run passed 529/530, then the repaired affected fixture passed
1/1, not a single all-green 530-case run. The
[Console gallery](https://gist.github.com/miguelbranco80/00cb9c549d8533c31eeb77935a9687e1)
contains 14 states and a 21.44-second interaction recording using simulated state.
Console and native image inputs are unchanged by this admission repair.

Independent Codex review of the full refreshed diff at
`95f24e2b12c0075475cb693f00f0cbc3103f1f0a` completed two passes with no
actionable P0–P2 findings. Types, full lint, format, workspace, CI inventory,
docs and flow checks passed; the 17-node flow rendered without errors and was
visually inspected. Later changes record this result only. Exact-final-head native
qualification on both architectures, approved live Teams messages/attachments,
production public Envoy ingress and required CI remain before-merge holds.

## Credential Sources and upstream refresh (2026-11-30)

[RFC-20261120-channel-provider-drivers](../rfcs/20261120-channel-provider-drivers.md)
merged to `main`. Before that merge, Slack channel credentials moved to
Credential Sources. This refresh applies the same rule to Teams:

- On bundled Kubernetes Compute, a save or deployment refuses a Teams
  `appPassword` that is not bound to a same-Namespace Credential Source.
- The Teams editor, the Credentials tab and Create Agent select a static
  Credential Source for the app password. The directory lookup sends `sourceId`.
- The QA `teams` scenario binds its invalid password through a static Source and
  selects the OCC TokenService for that run.

The plan number changed from 0045 to 0056 because `main` already uses 0045.
At this refresh, the live Teams proof and Console media still used a Namespace
Secret. The December verification below used a Credential Source.

## Live Teams callback evidence (2026-12-01)

At commit `3c12d1f14931927f683f8d44d5da9f3a562789f0`, Microsoft Teams sent
signed callbacks through a temporary Dev Tunnel to the `channels` listener in
a disposable Helm deployment. Envoy forwarded the callbacks to the native
Teams Gateway. The bot used an app password from a static Credential Source.
It replied in a personal chat before and after an Agent redeploy and replied
in the original thread to an allowed channel mention.
The Gateway received a denied sender's mention and an allowed sender's
message without a mention. Neither received a reply.

The same callback endpoint returned HTTP `200` for the configured bot and
HTTP `401` for a Microsoft callback addressed to a second registered test bot.
With `ChannelMessage.Read.Group` granted in the test Team, the Gateway saved
the same inline PNG bytes that Graph returned. The Agent read digits found
only in the image and replied in the original thread. SharePoint document byte
delivery and cross-tenant behavior remain unverified.

The Dev Tunnel provided public DNS and the public TLS certificate. The run
qualifies Microsoft callback delivery through the Helm listener. Direct
public ingress still needs a listener with public DNS and a publicly trusted
certificate, or an explicit reviewer decision accepting the tunnel evidence
for that hold.

At controller commit `0218cda7769ec7a6fa2bad43d7c9ab2c213ba8ec`, the Helm-installed
OCC used its Envoy egress listener to query Microsoft Graph. Channel and
member lookup returned HTTP `200` with the expected IDs in the consented
Team. Both lookups returned HTTP `400 CHANNEL_DIRECTORY_MISSING_SCOPE` in
the Team without consent. Graph rejected the former unqualified `userId`
field projection with HTTP `400`. The repaired member request uses the
default Graph representation.

## Contract split (2026-11-24)

Review asked to land the Channel Driver contract change on its own. The
per-provider Drivers, lookup `context`, `invalid_request` and `drivers.channel`
selection now come from
[RFC-20261120-channel-provider-drivers](../rfcs/20261120-channel-provider-drivers.md)
and its [primary plan](20261120-channel-provider-drivers.md). That change makes the lookup `provider` optional: an omitted provider is Slack, so
existing Slack clients keep working. Each Channel Driver declares its lookup
fields with `directoryContextSchema()`, and OCC validates them. This plan
adds only the Teams Driver, its `teams-channel` selection and its
declared lookup schema (app, tenant and Team UUIDs).

## Refresh and channel proxies (2026-11-23)

The refresh onto `b951774841` follows the split of the OCC controller into
modules: per-provider Channel Driver installation is in `driver-registry.ts`,
directory dispatch in `setup-discovery.ts` and multi-provider validation in
`deployment-channels.ts`. The chat-route header fix keeps the `browser` route
unchanged.

[Agent Gateway channel proxies](../../docs/reference/drivers/kubernetes-compute/channel-egress.md#upstream-proxy-configuration)
also apply to Teams Agents. Envoy still admits only the Teams Driver's
destinations; a selected proxy owns final DNS resolution and address checks,
including attachment downloads. The Teams guide states this boundary.

## Envoy egress port and Channel Driver selection (2026-11-20)

The Teams implementation moved onto `e88dc58831`, which includes managed
per-Agent channel egress. Review of that port changed the following:

- OCC installs the Slack and Teams Drivers per provider instead of one composite
  Driver. The lookup Driver input has no `provider` field; Drivers refuse
  foreign context and cursors with `400 INVALID_REQUEST`. Teams storage hosts
  move from Kubernetes Compute `runtime.channelEgress` to the `teams-channel`
  selection in `drivers.channel`.
- The chat route again keeps the trusted identity and scope headers that it
  sets, and it now also strips client `x-api-key` and Tailscale headers.
- Teams Gateways exclude the Compute-assigned Harness and peer status hosts from
  the process-wide channel proxy.
- Startup and the upgrade check refuse a Compute channel callback hostname that
  differs from the Helm `channels` listener.

Verification for this change is in the PR. Live Microsoft delivery, public
callback ingress, attachments and native image qualification remain pending.

## Original local verification record

On 2026-10-06, the regular console/API channel suite passed all 16 cases,
including authorized Teams password binding and retained independent access
policies. The real Helm packaging suite passed 34 cases. Kubernetes Compute
and proxy conformance passed 239 cases with one Linux-only argument-limit case skipped on macOS.
The four disposable real-cluster fixture cases passed without skips; they verify
existing API/worker/NetworkPolicy behavior, not native Teams messages or public
callback requests. Runtime-image integration separately verifies bundled SDK
registration and token rejection with networking disabled. Storybook previews
were rebuilt and all eight Teams states inspected; screenshots and a short
interaction video stay outside the checkout for PR attachment.

Build, lint, formatting, workspace/module boundaries, flow structure, and docs
length/navigation/link checks passed. These results do not remove the pending
live Microsoft and public ingress holds above.

## Change record

- 2026-10-06: Created from the verified source baseline.
- 2026-11-30: Moved the app password to Credential Sources and renumbered from 0045.
- 2026-12-01: Recorded the live Teams callback evidence and the remaining public ingress hold.
- 2026-12-01: Recorded the member lookup fix and the live Graph consent results.
