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

This implementation targets Microsoft Public cloud and password-based bot
credentials. SSO, sovereign clouds, federated credentials, and Teams approvers
are deferred. Existing Slack behavior and the OpenClaw source pin stay in scope
for regression verification.

## Design

- **Runtime.** The runtime image bundles `msteams` and its locked dependencies
  with the same source assembly as Slack.
- **Callback route.** The Teams Channel Driver declares its callback with
  `publicCallbackPath()`. Kubernetes Compute publishes the route on the shared
  public listener, on the `channels` domain; see
  [RFC-20261203-gateway-routing-domains](../rfcs/20261203-gateway-routing-domains.md)
  and [Teams callbacks](../../docs/reference/drivers/kubernetes-compute/networking-and-isolation.md#teams-callbacks).
- **Teams settings.** The Driver's callback method refuses the settings that
  would move its handler or change how it authenticates, at Configuration save,
  deployment admission and preparation. Deployment also requires managed mode
  and the `channels` domain; draft save stays allowed. See the
  [Teams limits](../../docs/reference/drivers/teams-channel.md#limits).
- **Channel Driver.** OCC installs one Channel Driver per provider, as
  [RFC-20261120-channel-provider-drivers](../rfcs/20261120-channel-provider-drivers.md)
  defines and its [primary plan](20261120-channel-provider-drivers.md)
  delivers. This plan adds the Teams Driver, its `teams-channel` selection in
  `drivers.channel`, and its lookup schema: the app, tenant and Team UUIDs,
  declared with `directoryContextSchema()`. The Driver owns Team-scoped
  directory lookup and the attachment storage hosts (`fileHosts`). Member
  requests use Graph's default representation, because Graph refuses an
  unqualified `userId` projection. The Slack and Teams Drivers share one
  [provider transport](../../docs/reference/drivers/channel.md#implementations).
- **Credentials.** On bundled Kubernetes Compute, a save or deployment refuses a
  Teams `appPassword` that is not bound to a same-Namespace Credential Source.
  The Teams editor, the Credentials tab and Create Agent select a static Source.
  The directory lookup sends `sourceId`.
- **Egress.** The Teams Driver declares Microsoft Public cloud destinations for
  [managed channel egress](../rfcs/20261118-channel-egress.md). Teams Gateways
  use their own Envoy listener, optionally through an
  [Agent Gateway channel proxy](../../docs/reference/drivers/kubernetes-compute/channel-egress.md#upstream-proxy-configuration),
  and OCC directory requests use the reserved OCC listener. Teams Gateways keep
  the Compute-assigned Harness and peer status hosts out of the process-wide
  channel proxy.
- **Helm listeners.** One Helm validation covers both public listeners,
  `channels` and `sandbox`; see
  [routing configuration](../../docs/reference/gateway-routing.md#routing-configuration).
- **Chat route.** The chat route keeps the trusted identity and scope headers
  that it sets, and strips client `x-api-key` and Tailscale headers.
- **Console.** The Teams editor uses the shared channel save transaction and
  the directory field that Slack uses.
- **Documentation.** The [operator guide](../../docs/guides/integrations/teams.md),
  configuration references, [flow](../../docs/flows/agent-channel-ingress.md),
  and [verification boundary](../../docs/testing/teams.md).

## Delivery requirements

Full delivery requires live Teams messages and real public Envoy ingress,
including denied requests and lifecycle cutover and cleanup. A missing test
tenant or public endpoint leaves those checks pending and keeps the PR in draft.
Synthetic SDK rejection and fixture Kubernetes tests cannot replace that proof.
Console persistence goes through the real development API, and changed
Storybook states need rebuilt screenshots and a short video.

## Open holds

- Direct public Envoy ingress: a `channels` domain with public DNS and a
  publicly trusted certificate, or an explicit reviewer decision that accepts
  the Dev Tunnel evidence below.
- Cross-tenant tokens.
- OneDrive file downloads from personal and group chats.
- Native qualification on AMD64 at the final head. All runs so far used arm64.
- Full upstream CI, including Linux First Agent Smoke.

## Verification record

Each entry names the commit and environment that it used.

**2026-10-06, local.** The console/API channel suite passed all 16 cases,
including authorized Teams password binding and retained independent access
policies. The real Helm packaging suite passed 34 cases. Kubernetes Compute and
proxy conformance passed 239 cases, with one Linux-only argument-limit case
skipped on macOS. The four disposable real-cluster fixture cases passed without
skips. They verify existing API, worker and NetworkPolicy behavior, not native
Teams messages or public callback requests. Runtime-image integration verified
bundled SDK registration and token rejection with networking disabled. All eight
rebuilt Teams Storybook states were inspected. Build, lint, formatting,
workspace and module boundaries, flow structure, and docs length, navigation
and link checks passed.

**2026-11-05, refresh onto `b891554203643c769f19d71860d03382bb9717bc`.** Before
the admission repair, the native channel Compute case failed with a missing
expected exception. The repaired Compute suite passed 405/405 without skips.
The real PostgreSQL and k3d provisioning file passed 2/2 without skips. It
includes refusal of Teams with missing Installation callback routing, before
provisioning admission, through the API's generic `409` conflict. A separate
callback-Pod case lacked Gateway API and Envoy CRDs in that fixture lane, so
the existing supported case was extended instead.

- Chromium and WebKit channel browser checks 41/41; directory and runtime
  assets 26/26; API compatibility 2/2.
- Native image build checks 35, plus 99 Control UI cases and both type graphs;
  native Teams SDK rejection and guarded-media checks 2/2.
- The broad Compute, proxy and Helm run passed 529/530; the repaired fixture
  then passed 1/1.
- A Console gallery recorded 14 simulated states and a 21.44-second interaction
  recording.
- Independent Codex review of the diff at
  `95f24e2b12c0075475cb693f00f0cbc3103f1f0a` found no actionable P0–P2 issues
  in two passes. The 17-node flow rendered and was inspected.

None of these results prove live public callback delivery.

**2026-11-20 to 2026-11-24, managed egress port and contract split.** The
implementation moved onto `e88dc58831` (managed per-Agent channel egress) and
then onto `b951774841` (OCC controller modules). Review moved the per-provider
Driver contract into its own RFC and PR. The PR records the verification for
these changes.

**2026-11-30, Credential Sources and upstream refresh.** The plan number changed
from 0045 to 0056 because `main` uses 0045. The QA `teams` scenario binds its
invalid password through a static Source and selects the OCC TokenService.

**2026-12-01, live Teams at `3c12d1f14931927f683f8d44d5da9f3a562789f0`.** A
disposable arm64 k3d cluster ran the Helm-installed OCC, PostgreSQL and Envoy
with a dedicated Codex Agent. The bot used an app password from a static
Credential Source. Microsoft Teams sent signed callbacks through a temporary
Dev Tunnel, which provided public DNS and TLS, to the Helm `channels` listener
and the native Teams Gateway.

- Microsoft validated the password through Envoy during deployment. A wrong
  password returned `400 CHANNEL_CREDENTIAL_CREDENTIALS_REJECTED`, and the
  serving revision and Gateway Pod stayed. The QA rejection helper confirmed
  this against the live release.
- The bot replied in a personal chat before and after a Console redeploy onto a
  new Gateway Pod. It replied in the original thread to an allowed channel
  mention. A denied sender's mention and an allowed sender's message without a
  mention reached the Gateway and got no reply.
- The callback returned `200` for the configured bot and `401` for a Microsoft
  callback addressed to a second registered bot. Through Envoy, unsigned and
  forged-identity requests returned `401`. `GET`, a neighboring path and the
  native admin path returned `404`.
- With `ChannelMessage.Read.Group` granted in the test Team, the Gateway saved
  the same inline PNG bytes that Graph returned. The Agent replied with digits
  that only the image contained.
- The Teams Gateway reached Graph and the configured OneDrive host with verified
  TLS. Envoy refused an unlisted OneDrive host and Slack on that listener, and
  the Harness could not use it. Agent deletion released the listener.
- The credentialed Helm channel-egress case passed for Slack-only, Teams-only
  and combined Agents. It verified cross-Agent listener denial in both
  directions, Teams Harness denial, and one live Slack reply with one native
  Codex turn after cutover.
- Locally, 904 Teams, Console, Compute, Configuration, Helm and QA input cases
  passed with one Linux-only skip. PostgreSQL Agent provisioning passed 58/58.
  The arm64 runtime passed both bundled Teams checks, and the First Agent Smoke
  helpers passed 8/8.

**2026-12-01, member lookup fix at `0218cda7769ec7a6fa2bad43d7c9ab2c213ba8ec`.**
Through the OCC Envoy listener, channel and member lookup returned the expected
IDs in the consented Team. Both returned `400 CHANNEL_DIRECTORY_MISSING_SCOPE`
in a Team without consent. The two lookup integration cases that failed before
the fix pass after it.

**2026-12-01, rework.** Review removed duplicated logic. The Slack and Teams
editors share one directory field, and both Drivers share one provider
transport. The Teams callback became a gateway-route kind, Configuration
content rules check the Teams settings, and Helm validates both public
listeners with one rule. The WebKit browser run and its CI lane were removed.
The runtime guarded-fetch case proves only proxy selection, and First Agent
Smoke sends an unsigned `POST` and a `GET` through Envoy to a Teams callback.
At `5e6d0d987` on macOS, the static and docs checks passed; 535 integration cases, 376 Kubernetes Compute conformance cases and 98 Helm packaging cases passed; and 1,548 of 1,574 Console browser cases passed, with the 19 failures also failing at `ea03f8078`. Helm rendered byte-identical manifests for valid values. The next entry records the live and Storybook evidence for this design.

**2026-12-01, live Teams at `5d79eef1953dd08efa662769432825e0eae7a8b5`.** Disposable
arm64 k3d clusters ran the Helm-installed OCC, PostgreSQL and Envoy with
controller `sha256:370b955b…` and runtime `sha256:ee531803…`. Microsoft Teams
sent signed callbacks through a temporary Dev Tunnel to the `channels` listener.

- The Console deployed and redeployed a Teams Agent with a static Credential
  Source; the bot replied in a personal chat on both revisions. A wrong
  password returned `400 CHANNEL_CREDENTIAL_CREDENTIALS_REJECTED`, and the
  serving revision and Gateway Pod stayed.
- An allowed channel mention got a threaded reply. A message without a mention
  and a denied sender's mention reached the Gateway and got no reply. A
  callback for a second registered bot returned `401`. The Gateway saved the
  same inline PNG bytes that Graph returned, and the Agent replied with digits
  only the image contained.
- Through Envoy, unsigned and reserved-identity callbacks returned `401`;
  `GET`, a neighboring path, the native handler path and the native browser
  administration path returned `404`.
- Through the shared provider transport, channel and member lookup returned the
  expected IDs in a Team with consent and `400 CHANNEL_DIRECTORY_MISSING_SCOPE`
  in a Team without consent.
- The credentialed Helm channel-egress case passed for Slack-only, Teams-only
  and combined Agents, with cross-Agent and Harness listener denials and one
  live Slack reply with one native Codex turn after cutover.
- Storybook was rebuilt at this commit, including the shared Slack and Teams
  directory field and the Teams `403` and `501` lookup states.

**2026-12-01, SharePoint channel file at `41b2a576e796d84722cdaa6762b6d80ae68461db`.**
The runtime inputs and images matched `5d79eef19`. The app had `Sites.Selected`
with `read` on the one disposable Team site, and `fileHosts` named the verified
SharePoint host. Graph answered the shared-file download with a `302` to one
redirect host and then `200`. The original 25-byte file, the Graph download and
the Gateway copy had the same SHA-256, and the bot replied in the thread with
the file's line. After the grant, consent and test app were removed, Graph
returned `403`.

**2026-12-08, live rerun at `e36aa9dafc3f1e971af6d876ee1e2fb613ac976d`.** Disposable
arm64 k3d clusters ran the Helm-installed OCC, PostgreSQL and Envoy with
controller `sha256:cf490642…` and runtime `sha256:6e62838b…`. Microsoft Teams
sent signed callbacks through a temporary Dev Tunnel to the `channels` domain
of the shared public listener.

- The Console deployed and redeployed a Teams Agent in development mode; the
  bot replied in a personal chat on both revisions. A wrong password returned
  `400 CHANNEL_CREDENTIAL_CREDENTIALS_REJECTED`, and the serving revision and
  Gateway Pod stayed.
- An allowed channel mention got a threaded reply. A denied sender's mention
  reached the Gateway and got no reply in 90 seconds. The Team and channel keys
  were native IDs.
- Through Envoy, unsigned and reserved-identity callbacks returned `401`;
  `GET`, a neighboring path and the native administration path returned `404`.
  Agent deletion removed the Gateway Pod, the callback returned `404`, and the
  Envoy egress policy returned to idle.
- The credentialed Helm channel-egress case passed for Slack-only, Teams-only
  and combined Agents, with cross-Agent and Harness listener denials and one
  live Slack reply after cutover.
- A Slack-only Agent read digits that only a PNG contained and returned the
  same 1,002 bytes. Its Gateway had `HTTPS_PROXY`, `NO_PROXY`,
  `NODE_USE_ENV_PROXY` and `OPENCLAW_PROXY_ACTIVE`. `files.slack.com` and
  `slack-files.com` completed TLS through its Envoy listener, and direct
  connections to both were denied.
- Storybook was rebuilt at this commit.
- Not rerun: the message without a mention, the callback for a second bot, the
  inline image, the SharePoint file and the live directory lookups.

First Agent Smoke passed in upstream CI at this commit. The Helm packaging and
docs length checks failed there and are fixed at `2f4149ce66`, which
regenerates the packaged OCC listener for `slack-files.com`.

**2026-12-08, outgoing channel document at `de9887df9bc0aecf7ba176234006eeb7bdb62c5f`.**
The Helm chart came from this commit and the images from `e36aa9dafc`; the
commits between them change only documentation and the packaged OCC listener.
The app had `Sites.Selected`, and `ChannelSettings.Read.Group` consent in the
one disposable Team. The Agent sent a 56-byte text document into a standard
channel.

- With no `write` grant and no site ID, Graph returned `403` and the bot
  reported the failed upload in the thread.
- With `write` on the Team's site, the upload succeeded with no site ID and
  with that site's ID. The file was in `OpenClawShared` in the default
  document library, with the same bytes, and the bot attached it in the thread.
- With the ID of a site that had no grant, Graph returned `403` and the bot
  posted no file.
- The Gateway had the proxy variables, reached Graph with verified TLS through
  its Envoy listener, and its direct connection to Graph was denied.
- Not run: group chats, private or shared channels, other file types and the
  sharing scope of the link.

After the grant was removed, Graph returned `403`.

## Change record

- 2026-10-06: Created from the verified source baseline.
- 2026-11-30: Moved the app password to Credential Sources and renumbered from 0045.
- 2026-12-01: Recorded the live Teams callback evidence and the remaining public ingress hold.
- 2026-12-01: Recorded the member lookup fix and the live Graph consent results.
- 2026-12-01: Reorganized into current design, open holds and a dated verification record.
- 2026-12-01: Updated the design for the shared directory field, provider transport, callback route kind, Teams settings rules and Helm listener validation.
- 2026-12-01: Recorded the live Teams, directory, Helm channel-egress and Storybook evidence at `5d79eef19`.
- 2026-12-01: Recorded the SharePoint channel file download and narrowed the file hold to OneDrive chat files.
- 2026-12-08: Recorded the live Teams, Slack file, Helm channel-egress and Storybook rerun at `e36aa9dafc`.
- 2026-12-08: Recorded the outgoing channel document sends at `de9887df9b` and the optional site ID.
