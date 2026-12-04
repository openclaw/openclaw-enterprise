---
created: 2026-09-27
updated: 2026-12-04
last_updated_session: authoring-run/f4cf615b-a84f-4e0d-8048-4dd8f5955ff7
---

# Agent Channel Directory Lookup Flow

## Overview

An authorized caller searches users or channels with a ready static Credential
Source. OpenClaw Control Plane (OCC) checks the caller's exact access, selects
the ChannelDriver installed for the named provider, resolves the Source through
its TokenService owner, and gives the token in memory to that Driver. The Driver
returns names, stable IDs, and workspace identity. The Agent or Configuration
stores only the selected IDs.

## Entry Points

- Trigger: an authorized caller posts a search or saved-ID lookup to the
  Namespace channel directory route with `sourceId`.
- Assumptions: the caller can create an Agent or update the exact Agent or
  Configuration, and can operate the selected same-Namespace Source. The
  Installation uses Kubernetes Compute with OCC TokenService or
  [OpenShell TokenService with API operator access](../reference/drivers/kubernetes-compute/gateway-credentials.md#openshell-operator-access).
- Source: `apps/controller/src/console/agents/slack-directory.mts:createSlackDirectoryField`,
  `packages/occ/src/setup-discovery.ts:SetupDiscovery.lookupChannelDirectory`,
  and `apps/controller/src/drivers/channel/slack.ts:SlackChannelDriver.lookupDirectory`.

Helm tells each process whether it mounted that process's operator key.
If only the Worker has one, OCC refuses OpenShell directory lookup before
it tries to read the Source. The API also leaves OpenShell Client registration
unavailable. Both processes still use the same Installation file.

## Flow

```mermaid
graph TD
  %%{init: {"themeVariables":{"fontSize":"14px"},"flowchart":{"htmlLabels":true,"nodeSpacing":24,"rankSpacing":28}}}%%
  UI["<b>Console</b><br/>Select bot Source"] --> A["<b>Directory API</b><br/>sourceId, provider and edit target"]
  A --> B["<b>OCC authorization</b><br/>Exact target and Source operate"]
  B --> C["<b>Qualification</b><br/>Ready static Source<br/>API can read the Source"]
  C --> P["<b>Provider Driver</b><br/>Installed Driver<br/>and its context schema"]
  P -->|no Driver: 501<br/>bad context: 400| R["<b>Refused</b><br/>before resolution"]
  P --> D["<b>TokenService</b><br/>Resolve current token"]
  D --> E["<b>OCC recheck</b><br/>Authority, owner, readiness"]
  E --> F["<b>ChannelDriver</b><br/>Provider via OCC listener"]
  F --> G["<b>Safe result</b><br/>Workspace, names, IDs"]
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  class B,C,P,D,E,F operation
```

## Execution Trace

### 1. Authorize and qualify the selected Source

`packages/occ/src/setup-discovery.ts:SetupDiscovery.channelDirectorySource`

The request names `sourceId`, the channel `provider`, optional provider-owned
`context`, and optionally the Agent or Configuration being edited. The API
treats a request without `provider` as a Slack lookup, so clients written before
provider selection keep working. OCC checks Agent create or exact target update
and `operate` on that same-Namespace Credential Source. It requires a ready
static Source with Kubernetes Compute and a TokenService that supports API lookup. OCC rejects a missing, foreign, or unsupported Source
before credential resolution or provider I/O.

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
listener. Agent and Harness grants remain separate. See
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
validated `context` in process to the ChannelDriver. With OpenShell custody,
TokenService reads with the API's operator certificate. If access fails, the
ChannelDriver receives no token. Lookup does not require Worker access.

The bundled Slack implementation rejects a value without the `xoxb-` bot-token
prefix before any provider request. It requires a bot identity from `auth.test` and pages through `users.list` or
`conversations.list`. Exact-ID searches and saved IDs use `users.info` or `conversations.info`.
The response contains at most 100 candidates and pagination state, never the token.
An incomplete page cannot establish that a name is absent or unique.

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
- Fixture and simulated provider tests do not prove a live Slack token, bot
  visibility, or channel message delivery.

## Related docs

- [ChannelDriver contract](../reference/drivers/channel.md)
- [Bundled Slack Channel Driver](../reference/drivers/slack-channel.md)
- [Credential Sources](../reference/credential-sources.md)
- [Agent plugin deployment flow](agent-plugins.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-04 01:26: Distinguish API lookup from Worker delivery. (authoring-run/f4cf615b-a84f-4e0d-8048-4dd8f5955ff7 - d6e0b1fb9d87c85d1a502d8464b0d36c9c046f5a)

- 2026-12-02 19:57: Trace OpenShell operator reads for authorized directory lookup. (authoring-run/2223a603-f90c-4a96-b565-5433a4d4fb6a - 7d7b1952e62c86c89c06827361c3d8fbf1bd0699)
- 2026-11-30 12:00: Select the provider's Driver and check its context before Source resolution. (RFC-20261120-channel-provider-drivers - a933f9bb9)

- 2026-11-26 09:34: Describe the accompanying local Source-backed directory candidate and pending Console cutover. (authoring-run/97afbc63-ab09-45c6-bf75-044b4068cfef - efc73b7aad6a82bdcdd5a54975a0852488a6edde)

- 2026-11-24 10:00: Send each lookup to its provider's installed Channel Driver; an omitted provider is Slack. (RFC-20261120-channel-provider-drivers - b9517748410b346b10a97fea7e20d81916ae9c1c)

- 2026-11-20 16:36: Point discovery to the setup catalog module. (authoring-run/81560d43-8d6a-40f6-8c1a-fa669ed36e0d - d7da2d9c7716128fb51147656fec44d22b896cc2)

- 2026-11-19 00:02: Routed provider requests through managed OCC channel egress (authoring-run/64d7828e-4701-4e9c-8c92-0b3617945c7a - e05a54b4b3daf86249c89aaeb2a8491dd52c80cc)

- 2026-11-14 00:08: Clarify pending client writes and fresh drain budgets in the accompanying Slack proxy correction. (authoring-run/7504b1da-810c-4ead-a42b-831ed5e9c3e8 - 3309c7be21ce3c3c0256eb470f294c75c2c771f1)

- 2026-11-13 22:19: Document bounded client write stalls in the accompanying Slack proxy change. (authoring-run/38e47fe4-fe4c-4f85-9b86-3a9cca43424e - bf84c5566fc92f97e7f9a4f7ae1f4a5778a0e83c)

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
