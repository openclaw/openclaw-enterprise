---
created: 2026-09-27
updated: 2026-12-27
last_updated_session: authoring-run/16c513bc-560c-4bd1-a470-27d70a9a8345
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
  Configuration, and can operate the selected same-Namespace Source. The
  Installation uses Kubernetes Compute with OCC TokenService or
  [OpenShell TokenService with operator access](../reference/drivers/kubernetes-compute/gateway-credentials.md#openshell-operator-access).
- Source: `apps/controller/src/console/agents/channel-directory.mts:createChannelDirectoryField`,
  `packages/occ/src/setup-discovery.ts:SetupDiscovery.lookupChannelDirectory`,
  and `packages/occ/src/driver-registry.ts:DriverRegistry.channelDriver`.

## Flow

```mermaid
graph TD
  %%{init: {"themeVariables":{"fontSize":"14px"},"flowchart":{"htmlLabels":true,"nodeSpacing":24,"rankSpacing":28}}}%%
  UI["<b>Console</b><br/>Select bot or app password Source"] --> A["<b>Directory API</b><br/>sourceId, provider and edit target"]
  A --> B["<b>OCC authorization</b><br/>Exact target and Source operate"]
  B --> C["<b>Qualification</b><br/>Ready static Source<br/>API can read the Source"]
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
`context`, and optionally the Agent or Configuration being edited. A request
without `provider` is a Slack lookup. OCC checks Agent create or exact target update
and `operate` on that same-Namespace Credential Source. It requires a ready
static Source. The [same check as Gateway delivery](../../packages/occ/src/controller-composition.ts)
verifies the selected Compute and TokenService. For an OpenShell Source,
OCC returns `409` if the Backend lacks `operatorTls`. It skips the token read
and the Slack request.

### 2. Read and use the current value

`packages/occ/src/setup-discovery.ts:SetupDiscovery.lookupChannelDirectory`

`apps/controller/src/composition/installation-config.ts` builds one Driver for
each `drivers.channel` selection with `createChannelProviders`, binds it to the
reserved OCC channel-egress listener from the validated Installation
configuration, and gives the same provider set to OCC (`installChannelDrivers`)
and Kubernetes Compute. Missing routing prevents provider I/O and never enables
direct fallback: lookup returns unavailable, and credential validation reports
a configuration conflict. Helm admits only the authorized API Pods to this
listener and permits Teams OAuth and Graph targets on port 443 alongside the
Slack targets, but not Teams storage or bot hosts. See
[channel egress](channel-egress.md) for policy enforcement and address checks.

`DriverRegistry.channelDriver` selects the Driver for the request's provider.
Without one, OCC returns `501 NOT_IMPLEMENTED`. OCC validates `context` against
that Driver's `directoryContextSchema()` and returns `400 INVALID_REQUEST` with
field paths on a mismatch, before the Source owner resolves the token. The
bundled Slack implementation declares an empty schema, so any context is
refused before a provider call.

OCC repeats exact authorization before the Source owner resolves the token.
After resolution, OCC rechecks target and Source authorization, Source readiness,
owner identity, and Compute qualification before it gives the token and the
validated `context` in process to the ChannelDriver. With OpenShell custody,
the API uses the shared operator identity for `GetProviderCredentials`.
If the read fails, OCC skips the Channel Driver call.

The bundled Slack implementation rejects a value without the `xoxb-` bot-token
prefix before any provider request. It requires a bot identity from `auth.test` and pages through `users.list` or
`conversations.list`. Exact-ID searches and saved IDs use `users.info` or `conversations.info`.
The response contains at most 100 candidates and pagination state, never the token.
An incomplete page cannot establish that a name is absent or unique.
If Slack returns `invalid_cursor` for a list request with a cursor,
`SlackChannelDriver.call` reports `invalid_request`. OCC returns
`400 INVALID_REQUEST` with `INVALID_VALUE` at `/cursor`, not a temporary 503.

`apps/controller/src/drivers/channel/teams.ts:TeamsChannelDriver.lookupDirectory`
exchanges the app password for a Graph token, resolves the native Team ID with
`primaryChannel`, and reads only that Team's standard channels or member
roster. A Graph `404` for the Team returns `400 INVALID_REQUEST` for
`/context/teamId`. Member requests use Graph's default representation, which
includes `userId`. Microsoft checks application RSC consent independently of
OCC authorization; missing consent does not affect bot credential admission.
The cursor stores a SHA-256 digest of the app, tenant, Team, lookup kind and
normalized query. This leaves room for the Graph skip token within OCC's
2,048-character limit. The Driver checks the digest and rebuilds the Graph URL.

`apps/controller/src/drivers/channel/transport.ts:fetchProviderJson` sends
every Slack and Teams request. It refuses redirects, ends a request after eight
seconds or on caller cancellation, and cancels the unused body of a
non-success response, which releases transport capacity. It reads at most
8,000,000 bytes of a success body before it parses the JSON; overflow cancels
the read and returns `invalid_response`. It adds no automatic retry.

### 3. Select names in the shared Console field

`apps/controller/src/console/agents/channel-directory.mts:createChannelDirectoryField`

The Slack and Teams editors use one directory field. Each provider supplies
only its wording and exact-ID rules: `agents/slack-directory-provider.mts:SLACK_DIRECTORY`
and the Teams definition in `channels/teams.mts`. The editor presents credential
selection before channel access. The field waits 300 ms after typing and shows
each candidate's name and exact ID. Its result panel overlays the form, as the
credential picker does in `apps/controller/src/console/console.css`. The field
divides the provider's returned batch into
[display pages](../reference/drivers/slack-channel.md). Previous and Next reuse
those pages before Next follows the provider cursor. An empty provider page with
a continuation still offers Next. New input, dismissal, or a changed lookup
context cancels the queued search and its browser request; generation checks
also discard obsolete responses. Browser cancellation does not cancel provider
work that the API has started.

If the next request times out, loses its connection, or returns 408, 429, 500,
502, 503, or 504, `load` shows the error and restores the current page without
an active option. This requires the same search, lookup context, and workspace.
Next retries the same cursor, even after an empty page. Enter also retries while
the error is visible unless it selects an active option or adds exact IDs.
The field does not retry a failed request automatically. An initial failure or
a refusal such as 403 or 501 does not restore choices. A 403 remains a refusal
even if the browser cannot read the body after receiving the headers. A 401
ends the session.

When OCC rejects the cursor, `load` discards it and hides the results and pager.
Enter starts the same search from the first page unless the text contains valid
exact IDs. In that case, Escape then Down restarts the search without adding
the IDs. Both paths keep the existing selections.

Selecting a result, or typing exact IDs in the search box and pressing Enter,
adds removable chips; search text remains separate from committed IDs. Plugin
approver fields accept raw Slack user IDs; directory-selected approvers remain
workspace-qualified. The panel prevents the default mouse-down action, so focus
stays in the search box during a pointer selection and the search box names the
active option. Arrow keys move the active option; Enter confirms it. Escape
closes the list and retains input focus and text. With the list closed, plain
Down starts a fresh authorized search and activates its first result. Clicking
the focused input also starts a fresh search, without an active option. Neither
action commits a selection.

The field resolves saved IDs again when the editor opens or the lookup context
changes. `channel-directory.mts:lookupNames` sends a view's first name lookup
alone (`request-turns.mjs`); the others wait until one succeeds, then go at
once. A `403` answers the lookups waiting behind it for the same Source, unsent,
so each field shows the API's named refusal and the API audits one denial. A
`501` states that directory lookup is not enabled for this installation and asks
for exact IDs. A lookup still waiting when its page is left is not sent. Exact-ID
entry stays available after any failure. No directory result changes the saved
Configuration until the operator saves the channel edit.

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

`apps/controller/src/console/channels/teams.mts:appendFields`

The Teams editor accepts a native Team ID for manual setup, or a Team link/group
UUID for lookup. For a new Team, lookup resolves a bare group UUID to the
native Team ID before save. A mismatch between the link and lookup blocks
the save. For the same Team, `updatedValues` keeps the exact saved key,
including a group UUID or a prefixed native ID. `channelKeys` maps each
directory ID back to the saved channel key so reselecting a channel keeps
its tool rules. The Team keeps its tool rules even
when its channel list is empty.
Search and saved-name hydration use the selected app-password
Credential Source and exact Configuration edit target. Selecting a candidate
adds its exact ID. Manual sender entries require Entra object IDs.

For **Enable channel conversations**, `support` uses the Teams policy first,
then `channels.defaults.groupPolicy`. A site-only edit preserves inheritance
even with an empty channel list. Removing the last channel disables channel
conversations so a sender list cannot grant access across Teams.

Native Teams applies `allowFrom` to channel senders while `groupAllowFrom` is absent
or empty, so the editor shows that inherited list and follows personal-list
edits. Saving inherited access leaves `groupAllowFrom` unset. Changing channel
people or the access choice sets channel access separately. The draft records
this choice so **Reload draft** preserves it even if both lists contain the
same people. Opening personal messages also separates channel access and
keeps the existing channel senders.
It also saves the optional SharePoint site ID in native
`channels.msteams.sharePointSiteId`; clearing the field removes that key.
Saving this setting performs no provider request or permission grant; see
[outgoing channel files](../guides/integrations/teams.md#configure-outgoing-channel-files).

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
  calls against a local HTTP Microsoft protocol fixture, including a missing
  `teamId` and an unknown Team. Live RSC consent remains a separate
  [Teams verification](../testing/teams.md) requirement.
- Fixture tests do not prove a live Slack token, bot visibility, or message
  delivery.

## Related docs

- [ChannelDriver contract](../reference/drivers/channel.md)
- [Bundled Teams Channel Driver](../reference/drivers/teams-channel.md)
- [Bundled Slack Channel Driver](../reference/drivers/slack-channel.md)
- [Credential Sources](../reference/credential-sources.md)
- [Agent plugin deployment flow](agent-plugins.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-27 17:59: Distinguish rejected Slack cursors and interrupted refusals from temporary page failures in the accompanying change. (authoring-run/16c513bc-560c-4bd1-a470-27d70a9a8345 - 6d2186afd586f8f31ce7e6c0adc147cf33c07a48)

- 2026-12-27 16:24: Describe how the Console restores a directory page and retries its cursor after a temporary failure in the accompanying change. (authoring-run/cebe8a20-8ac0-4bb2-be2b-39088363ef66 - dd119d393f5d8bbda5feb81c2704539bf9b2c86f)

- 2026-12-16 07:41: Explain how the editor preserves prefixed channel keys and shared policy on empty lists. (authoring-run/4323c6c7-913b-40d3-96f5-b51051adfeab - eff3cc7730d21c1b70efa0837152b5db93168c67)

- 2026-12-15 23:29: Explain how Teams preserves the shared channel policy. (authoring-run/d8bd1a98-abbc-4736-90f5-00600d5e3c5d - e735e0d80beb99561e2caef64f71db9355b689b0)

- 2026-12-15 22:49: Cover saved Team rules with no selected channels. (authoring-run/263b55ee-04ca-4630-af1c-0caeb67e7f27 - 29cf73e281e74acfc183771abb3b453246d602b7)

- 2026-12-15 22:03: Explain how Teams cursors fit the directory response limit. (authoring-run/4e009dd9-abb6-4072-8bb0-ca365deb9487 - 64a231d0915e0f1e18587623aa224107433fa0bf)

- 2026-12-15 18:40: Cover prefixed native Team keys when the editor saves policies. (authoring-run/25576a0a-2ba6-4106-9642-2d2e804af0b2 - 0253d0483fe97d81cece7a502c28fd261dc4d7a3)

- 2026-12-15 16:55: Trace how the editor preserves policies keyed by a Team group UUID. (authoring-run/4d61127f-f941-437b-9bc9-e66ce0a8ee4f - a80179de91d91df8558ee28fc752607e8f1dd813)

- 2026-12-12 18:58: Record manual sender IDs and channel access after a save conflict. (authoring-run/22b295aa-7f00-4ec4-a727-2d876aa69de4 - ab549e23ea79d8de1b8cba482a71264cd66cef93)

- 2026-12-04 08:58: Trace directory lookup with shared OpenShell operator access. (authoring-run/a3240340-2544-46d7-a96a-401477a1aa7f - 17f59e94fb153c2d6506c3c499aede52d75a8e33)
- 2026-12-04 01:26: Distinguish API lookup from Worker delivery. (authoring-run/f4cf615b-a84f-4e0d-8048-4dd8f5955ff7 - d6e0b1fb9d87c85d1a502d8464b0d36c9c046f5a)

- 2026-12-02 19:57: Trace OpenShell operator reads for authorized directory lookup. (authoring-run/2223a603-f90c-4a96-b565-5433a4d4fb6a - 7d7b1952e62c86c89c06827361c3d8fbf1bd0699)
- 2026-12-01 13:56: Describe the shared Slack and Teams directory field and provider transport in the accompanying change. (authoring-run/73c36b07-2b3a-4d6d-a57f-7761247d7d17 - ea03f80785e471a47439ff284a452432a88a4fae)

- 2026-12-01 12:19: Use Graph's default member response so Teams name lookup receives the Entra user ID. (authoring-run/acc5813d-610b-462b-89f9-4a610a02d179 - 6c87b45db9122b701c8b7cd5cb033167bd7f2824)

- 2026-11-30 12:00: Select the provider's Driver and check its context before Source resolution. (RFC-20261120-channel-provider-drivers - a933f9bb9)

- 2026-11-26 09:34: Describe the accompanying local Source-backed directory candidate and pending Console cutover. (authoring-run/97afbc63-ab09-45c6-bf75-044b4068cfef - efc73b7aad6a82bdcdd5a54975a0852488a6edde)

- 2026-11-24 10:00: Send each lookup to its provider's installed Channel Driver; an omitted provider is Slack. (RFC-20261120-channel-provider-drivers - b9517748410b346b10a97fea7e20d81916ae9c1c)

- 2026-11-20 16:36: Point discovery to the setup catalog module. (authoring-run/81560d43-8d6a-40f6-8c1a-fa669ed36e0d - d7da2d9c7716128fb51147656fec44d22b896cc2)

- 2026-11-20 00:40: Document directory provider selection and the managed OCC egress listener. (authoring-run/54a714d8-60c2-4824-b3a2-2fbd2b090ead - e88dc5883143e5fe39cffb0199ae5c0bac147cb7)

- 2026-11-19 00:02: Routed provider requests through managed OCC channel egress (authoring-run/64d7828e-4701-4e9c-8c92-0b3617945c7a - e05a54b4b3daf86249c89aaeb2a8491dd52c80cc)

- 2026-11-14 00:08: Clarify pending client writes and fresh drain budgets in the accompanying Slack proxy correction. (authoring-run/7504b1da-810c-4ead-a42b-831ed5e9c3e8 - 3309c7be21ce3c3c0256eb470f294c75c2c771f1)

- 2026-11-13 22:19: Document bounded client write stalls in the accompanying Slack proxy change. (authoring-run/38e47fe4-fe4c-4f85-9b86-3a9cca43424e - bf84c5566fc92f97e7f9a4f7ae1f4a5778a0e83c)
- 2026-11-05 00:21: Refresh callback, provider transport, and typed Console owners against pinned upstream. (authoring-run/eb325c8c-65eb-4385-a7c0-21c2839e6da6 - 93c1dc4f24b9f544b26a451b71a0cfeff34be4fc)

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
