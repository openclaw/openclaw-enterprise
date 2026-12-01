---
created: 2026-09-27
updated: 2026-12-01
last_updated_session: authoring-run/acc5813d-610b-462b-89f9-4a610a02d179
---

# Agent Channel Directory Lookup Flow

## Overview

An authorized caller searches Slack users or channels, or one Teams Team's
standard channels and members, with a ready static Credential Source. OpenClaw
Control Plane (OCC) checks the caller's exact access, selects the ChannelDriver
installed for the named provider, resolves the Source through its TokenService
owner, and gives the token in memory to that Driver. The Driver returns names,
stable IDs, and workspace identity. The Agent or Configuration stores only the
selected IDs.

## Entry Points

- Trigger: the Console Slack or Teams editor, or another authorized caller, posts
  a search or saved-ID lookup to the Namespace channel directory route with
  `sourceId`.
- Assumptions: the caller can create an Agent or update the exact Agent or
  Configuration, and can operate the selected same-Namespace Source. Its owner
  and Compute must be the qualified OCC TokenService and Kubernetes Compute pair.
- Source: `apps/controller/src/console/agents/slack-directory.mts:createSlackDirectoryField`,
  `packages/occ/src/setup-discovery.ts:SetupDiscovery.lookupChannelDirectory`,
  and `packages/occ/src/driver-registry.ts:DriverRegistry.channelDriver`.

## Flow

```mermaid
graph TD
  %%{init: {"themeVariables":{"fontSize":"14px"},"flowchart":{"htmlLabels":true,"nodeSpacing":24,"rankSpacing":28}}}%%
  UI["<b>Console</b><br/>Select bot or app password Source"] --> A["<b>Directory API</b><br/>sourceId, provider and edit target"]
  A --> B["<b>OCC authorization</b><br/>Exact target and Source operate"]
  B --> C["<b>Qualification</b><br/>Ready static Source<br/>OCC + Kubernetes"]
  C --> P["<b>Provider Driver</b><br/>Installed Driver<br/>and its context schema"]
  P -->|no Driver: 501<br/>bad context: 400| R["<b>Refused</b><br/>before resolution"]
  P --> D["<b>TokenService</b><br/>Resolve current token"]
  D --> E["<b>OCC recheck</b><br/>Authority, owner, readiness"]
  E -->|slack| F["<b>Slack Driver</b><br/>Workspace and directory pages"]
  E -->|msteams| T["<b>Teams Driver</b><br/>Graph token, then Team<br/>channels or members"]
  F --> G["<b>Safe result</b><br/>Workspace, names, IDs"]
  T --> G
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  class B,C,P,D,E,F,T operation
```

## Execution Trace

### 1. Authorize and qualify the selected Source

`packages/occ/src/setup-discovery.ts:SetupDiscovery.channelDirectorySource`

The request names `sourceId`, the channel `provider`, optional provider-owned
`context`, and optionally the Agent or Configuration being edited. The API
treats a request without `provider` as a Slack lookup, so clients written before
provider selection keep working. OCC checks Agent create or exact target update
and `operate` on that same-Namespace Credential Source. It requires a ready
static TokenService Source and the qualified OCC TokenService/Kubernetes Compute
pair. A missing, foreign, or unsupported Source is rejected before credential
resolution or provider I/O.

### 2. Read and use the current value

`packages/occ/src/setup-discovery.ts:SetupDiscovery.lookupChannelDirectory`

`apps/controller/src/composition/installation-config.ts` builds one Driver for
each `drivers.channel` selection with `createChannelProviders`, binds it to the
reserved OCC channel-egress listener from the validated Installation
configuration, and gives the same provider set to OCC (`installChannelDrivers`)
and Kubernetes Compute. `DriverRegistry.channelDriver` selects the Driver for
the request's provider; a provider without one returns 501. Missing routing prevents provider
I/O; it never enables direct fallback. Directory failures are returned as
unavailable. Credential validation reports a configuration conflict when the
managed route is absent. Helm admits only the authorized API Pods to this
listener and permits Teams directory OAuth and Graph targets on port 443
alongside the Slack targets; it does not include Teams storage or bot hosts.
Agent and Harness grants remain separate. See
[channel egress](channel-egress.md) for policy enforcement and address checks.

OCC selects the ChannelDriver installed for the provider. Without one, it
returns `501 NOT_IMPLEMENTED`. OCC validates `context` against that Driver's
`directoryContextSchema()` and returns `400 INVALID_REQUEST` with field paths on
a mismatch, before the Source owner resolves the token. The bundled Slack
implementation declares an empty schema, so any context is refused before a
provider call.

OCC repeats exact authorization before the Source owner resolves the token.
After resolution, OCC rechecks target and Source authorization, Source readiness,
owner identity, and Compute qualification before it gives the token and the
validated `context` in process to the ChannelDriver. An OpenShell-owned Source
is not qualified for this path.
The bundled Slack implementation rejects a value without the `xoxb-` bot-token
prefix before any provider request. It requires a bot identity from `auth.test` and pages through `users.list` or
`conversations.list`. Exact-ID searches and saved IDs use `users.info` or `conversations.info`.
The response contains at most 100 candidates and pagination state, never the token.
An incomplete page cannot establish that a name is absent or unique.

`apps/controller/src/drivers/channel/teams.ts:TeamsChannelDriver.lookupDirectory`
declares the nonsecret app, tenant and Entra group UUIDs as its required lookup
context, which OCC validates before the Secret read. The Teams adapter exchanges the app
password for a Graph token, resolves the native Team ID with `primaryChannel`,
and reads only that Team's standard channels or member roster. Member requests
use Graph's default representation, which includes the derived `userId`
field. The Driver selects the matched IDs and names for OCC's response.
Microsoft checks application RSC consent independently of OCC authorization.
The Driver bounds requests, bodies and continuation, rejects redirects, and reconstructs
Graph URLs from checked scope and pagination tokens. Missing Graph consent does
not participate in bot deployment credential admission.
`apps/controller/src/drivers/channel/slack.ts:SlackChannelDriver.call`
cancels an unused response body on a non-success HTTP status before returning
the safe rate-limit or unavailable error. This releases occupied transport
capacity even when the error body has not finished. The same request owner
serves credential validation; no automatic retry is added. Successful responses
have an 8,000,000-byte streaming cap before decoded JSON is checked against the
existing limit of 2,000,000 UTF-16 code units. Overflow cancels the body read and returns `invalid_response`.

### 3. Save selected IDs in the Console

`apps/controller/src/console/channels/slack.mts:appendFields`,
`apps/controller/src/console/agents/slack-directory.mts:createSlackDirectoryField`

The Console presents bot-token selection before channel access and explains that
name lookup needs that token. It debounces typing and shows each candidate's name,
exact ID, and workspace. The directory result panel overlays the form, following
the credential picker pattern in `apps/controller/src/console/console.css`. Closing
results on focus loss cancels pending searches without moving the clicked control;
name-status hints retain their layout space while results are open. It buffers the provider's complete returned batch and divides it into
[display pages](../reference/drivers/slack-channel.md). Previous and Next reuse
those pages before Next follows the provider cursor. An empty provider page with
a continuation still offers Next. New input, dismissal, or a changed Source
cancels the queued search and its browser request; generation checks also discard
obsolete responses. Browser cancellation does not guarantee cancellation of
provider work already started by the API.

Selecting a result or confirming pasted IDs adds removable chips to the field;
search text remains separate from committed IDs. Plugin approver fields accept
raw Slack user IDs when lookup is unavailable; directory-selected approvers
remain workspace-qualified. Arrow keys move the active option; Enter confirms it.
Escape closes the list and retains input focus and text. With the list closed,
plain Down starts a fresh authorized search and activates its first current result.
Clicking the focused input also starts a fresh search, without an active option.
Neither action commits a selection. Dismissal, new input, or a changed Source
cancels pending activation with the search.
It resolves saved IDs again when the editor opens or the
selected Source changes. A view sends the first of these name lookups alone
(`slack-directory.mjs:nameLookupInTurn`, `request-turns.mjs`); the others wait
until one succeeds, then go at once. A `403` answers the lookups waiting behind
it for the same Source, unsent, so each field shows that refusal and the API
audits one denial; once no lookup is pending, a later one asks again. A lookup
still waiting when its page is left is not sent. A denied or failed lookup leaves manual exact-ID entry
available; no directory result changes the saved Configuration until the
operator saves the channel edit.

When Agent detail performs a browser-refocus access check, it keeps the mounted
view. The picker keeps its open query and results while controls are temporarily
inert; moving focus to another Console control closes the list. Read-only
directory lookups do not invalidate tab retention, so a completed search can
keep its picker when switching Agent tabs and returning.
Those results are from the last authorized lookup. A new search rechecks the
exact edit target and selected credential's `operate` grant, and denied Agent access removes the
view.

### 4. Select Teams names without changing native access semantics

`apps/controller/src/console/channels/teams.mts:support` first keeps native
group access based only on sender allowlists outside the limited editor.
Their JSON remains inspectable; no editor save can disable that existing policy.

`apps/controller/src/console/channels/teams.mts:appendFields`,
`apps/controller/src/console/agents/teams-directory.mts:createTeamsDirectoryField`

The Teams editor accepts a native Team ID for manual setup, or a Team link/group
UUID for lookup. A successful lookup resolves a bare group UUID to the native
bot Team ID before channel access can be saved. Link/native ID mismatch rejects
the result. Search and saved-name hydration use the selected app-password Credential Source
and exact Configuration edit target. Context changes clear names and results,
abort the browser request and discard stale responses. Selecting a candidate
adds its exact ID to the editable ID list; names and search text are not saved.
Result buttons and Load more retain search focus on pointer-down, so Safari does
not hide them on blur before their click handlers run. Keyboard activation,
Escape and focus leaving the field retain their existing behavior.
The existing channel transaction persists channel and personal rules. Native
Teams applies `allowFrom` to channel senders while `groupAllowFrom` is absent,
so the editor shows that inherited list and follows personal-list edits. Channel
access stays inherited until the user changes channel people or the access
choice, and while it equals the personal list; save then leaves
`groupAllowFrom` unset. A draft restore replays field values without bubbling
events, so it is not a user change. Choosing the Open personal-message policy
does not open inherited channels: channel access keeps its people and becomes a
separate setting, which the editor states.
It also saves the optional SharePoint site ID in native
`channels.msteams.sharePointSiteId`; clearing the field removes that key. The
editor describes outgoing storage and native organization-scoped channel links.
Saving this setting performs no provider request or permission grant; see
[outgoing channel files](../guides/integrations/teams.md#configure-outgoing-channel-files).
Only native IDs persist, so reopening requires a Team link again for browsing.
Manual IDs remain available after missing-consent or provider errors.

## Debugging and Verification

- A denied Source lookup requires checking the exact edit permission and Source
  `operate` grant. A token, scope, rate limit, or provider error returns a
  safe code without the token or upstream payload.
- An unavailable lookup requires the managed OCC listener. Check the
  [channel egress fleet](../reference/drivers/kubernetes-compute/channel-egress.md)
  and its exact API Pod grant before retrying.
- Directory conformance tests cover provider pagination, safe errors, and native
  HTTP connection recovery after unfinished 429 and 503 response bodies. The
  OCC API integration test covers both authorization checks and response
  projection. Browser checks cover name display and exact-ID saving.
- The Agent plugin approver browser check holds the refocus access read and
  verifies that an open directory search remains available without a second lookup.
- Teams API integration and browser checks exercise real controller and Driver
  calls against a local HTTP Microsoft protocol fixture; live RSC consent remains
  a separate [Teams verification](../testing/teams.md) requirement.
- Fixture and simulated provider tests do not prove a live Slack token, bot
  visibility, or channel message delivery.

## Related docs

- [ChannelDriver contract](../reference/drivers/channel.md)
- [Bundled Teams Channel Driver](../reference/drivers/teams-channel.md)
- [Bundled Slack Channel Driver](../reference/drivers/slack-channel.md)
- [Credential Sources](../reference/credential-sources.md)
- [Agent plugin deployment flow](agent-plugins.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-01 12:19: Use Graph's default member response so Teams name lookup receives the Entra user ID. (authoring-run/acc5813d-610b-462b-89f9-4a610a02d179 - 6c87b45db9122b701c8b7cd5cb033167bd7f2824)

- 2026-11-30 12:00: Select the provider's Driver and check its context before Source resolution. (RFC-20261120-channel-provider-drivers - a933f9bb9)

- 2026-11-26 09:34: Describe the accompanying local Source-backed directory candidate and pending Console cutover. (authoring-run/97afbc63-ab09-45c6-bf75-044b4068cfef - efc73b7aad6a82bdcdd5a54975a0852488a6edde)

- 2026-11-24 10:00: Send each lookup to its provider's installed Channel Driver; an omitted provider is Slack. (RFC-20261120-channel-provider-drivers - b9517748410b346b10a97fea7e20d81916ae9c1c)

- 2026-11-20 16:36: Point discovery to the setup catalog module. (authoring-run/81560d43-8d6a-40f6-8c1a-fa669ed36e0d - d7da2d9c7716128fb51147656fec44d22b896cc2)

- 2026-11-20 00:40: Document directory provider selection and the managed OCC egress listener. (authoring-run/54a714d8-60c2-4824-b3a2-2fbd2b090ead - e88dc5883143e5fe39cffb0199ae5c0bac147cb7)

- 2026-11-19 00:02: Routed provider requests through managed OCC channel egress (authoring-run/64d7828e-4701-4e9c-8c92-0b3617945c7a - e05a54b4b3daf86249c89aaeb2a8491dd52c80cc)

- 2026-11-14 00:08: Clarify pending client writes and fresh drain budgets in the accompanying Slack proxy correction. (authoring-run/7504b1da-810c-4ead-a42b-831ed5e9c3e8 - 3309c7be21ce3c3c0256eb470f294c75c2c771f1)

- 2026-11-13 22:19: Document bounded client write stalls in the accompanying Slack proxy change. (authoring-run/38e47fe4-fe4c-4f85-9b86-3a9cca43424e - bf84c5566fc92f97e7f9a4f7ae1f4a5778a0e83c)
- 2026-11-05 00:21: Refresh callback, provider transport, and typed Console owners against pinned upstream in the accompanying uncommitted merge. (authoring-run/eb325c8c-65eb-4385-a7c0-21c2839e6da6 - 93c1dc4f24b9f544b26a451b71a0cfeff34be4fc)

- 2026-10-16 18:08: Expose the optional native Teams upload destination and preserve its save/clear semantics. (01a1345f-9591-7c21-9306-c235c3bd6ee3 - d279f3bcb15a)

- 2026-10-16 11:37: Preserve Teams picker results until pointer selection completes; cover WebKit selection and saved IDs in the accompanying change. (authoring-run/f0d20376-2b63-4a3d-a149-2bf2e44da769 - 17445a8c66ef)

- 2026-10-10 22:48: Keep sender-only native Teams policies outside the limited channel editor (authoring-run/4c4cf7ac-5025-4ac6-9cb5-1ae3fcc217a9 - a2f7ad762117)
- 2026-10-07 11:21: Add Team-scoped Graph lookup, native Team ID resolution and name selection alongside Slack in the accompanying implementation. (authoring-run/5acd9a8d-44df-4f9b-8daa-9269c2040340 - 948cb3e61636338be4692bd45114446d6c941890)

- 2026-11-04 22:37: Document closed-picker reopening and pending activation cancellation in the accompanying local change. (authoring-run/1bc99c10-f761-424e-9533-b6e6a6ae9975 - 80b9e2c5238385ff8a8f52e9ab047b76da4c8fb4)

- 2026-10-30: Send a view's first name lookup alone and the rest after it succeeds, so a revoked grant costs one audited denial. (2939)

- 2026-10-25: Name the Slack proxy settings, and keep a retry for another approved route, when production credential validation cannot connect to Slack. (findings 2521, 2531, 2532)

- 2026-10-14 12:23: Document streaming and decoded Slack response limits. (authoring-run/a404e7a3-9acf-4b50-9307-31e50b1b3582 - 4727e9b109a2127150e03e39e859d45e0668f82f)

- 2026-10-05 19:32: Describe failed HTTP response cleanup and native connection recovery. (authoring-run/eb95c719-31db-483c-9db3-c9573329209d - 5a2dd43d2e524637e7173457def040fa79d42a93)

- 2026-09-28 15:37: Document the managed Helm Slack proxy path and selector-scoped API egress. (authoring-run/5b79ed06-59ff-4a5d-9cf4-0479d7c8d717 - 6c56149f1f2b7290d8526d87c3624c9b7db09fbf)

- 2026-09-28 01:19: Document raw Slack user ID entry for plugin approver fields. (01a0e579-79b9-7a22-b707-d5bc1e024e31 - f90ca58bf4085a6075faa1c46e75ee96d2fbdafb)

- 2026-09-27 23:35: Put credentials first and prevent result dismissal from moving form controls during a click. (01a0e4d2-4f51-7780-b0fc-2352cb99078f - bb11b3974bc7ec80db1dd4cfab4e1a166e386de3)

- 2026-09-27 22:07: Preserve open Slack directory results through Console refocus checks. (01a0e4c7-ee1f-79a1-a8dd-9e423c47d564 - f56e99c912e9c77a23b7d5f02e765a35dc1f5fce)

- 2026-09-27 21:52: Buffer directory results for compact pages and cancel superseded browser searches. (01a0e4d2-4f51-7780-b0fc-2352cb99078f - 1e1628335710f7bcb66e0c3d0d6bdc35b6a0baaf)

- 2026-09-27 21:03: Replace modal lookup with inline search and selected chips. (01a0e49c-a051-7df2-9689-3bc1e0ac51c8 - ab70527a70201544d29b72c60ced7b9133910e92)

- 2026-09-27 08:51: Document production Slack directory proxy selection and egress. (01a0df20-f340-7810-bb59-b1df6c0bbbd3 - 1a2764952c421bfee00ed6892714366292c2741a)
- 2026-09-27 06:41: Describe authorized Slack directory lookup. (01a0df20-f340-7810-bb59-b1df6c0bbbd3 - 1d7b0b3b4e419cb8e085996be873ec233eeabf6d)
