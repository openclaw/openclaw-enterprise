---
created: 2026-09-28
updated: "2026-12-16"
last_updated_session: "authoring-run/4bf6ab40-e9ff-4701-a5f7-bc966d230537"
---

# Console Agent sharing and removal

## Overview

Trace how Agent detail shares one Agent with an existing Principal and removes
one explicit Agent binding. The trace starts when Agent detail's Access tab
mounts the sharing panel and stops at policy configuration; native gateway admission and
runtime readiness belong to the [native admin flow](../agent-native-admin.md).
See the [parent flow](../platform-console.md) and the
[sharing reference](../../reference/console/agent-sharing.md).

## Entry Points

- `apps/controller/src/console/agents/access.mts:renderAgentAccess` renders the
  sharing panel on Agent detail's Access tab.
- `apps/controller/src/console/agents/detail.mts:renderAgentDetail` mounts it when
  that tab first opens.
- Assumptions: a signed-in Installation administrator, an existing Principal ID,
  and the Namespace IAM policy endpoints.

## Flow

```mermaid
graph TD
  A["Access tab mounts sharing panel"] --> B["Read direct Agent bindings and referenced Roles"]
  B -->|policy denied| K["Keep other Agent panels available"]
  B -->|policy read| H["Show current direct grants by subject"]
  H -->|human Principals listed| N["Read display names for the exact Agent"]
  N -->|available| L["Update labels by Principal ID"]
  H --> C["Choose Chat or acknowledge<br/>Native administration"]
  C --> D["Reread policy; find or create Namespace read Role"]
  D --> E["Bind Namespace read to the exact Namespace"]
  E --> F["Find or create Agent read Role<br/>with interact or administer"]
  F --> G["Bind it to the selected Agent"]
  C --> P["Hold version and page changes"]
  G -->|confirmed steps| H
  G --> U["Release the hold"]
  B -->|read failure| Q["Offer Retry and block writes"]
  C -->|uncertain| Q
  Q -->|Retry| T["Recheck caller permissions"]
  T --> B
  H --> R["Remove one selected Agent binding"]
```

## Execution Trace

### 1. Mount the panel and read policy

`apps/controller/src/console/agents/access.mts:renderAgentAccess`

The Access tab mounts sharing independently of version/configuration reads and
native admission. Agent detail leaves the tab out when the console's Installation-access
answer already showed the person lacks Installation administration: the policy
endpoints require it and the API audits each denial.

`readDirectGrants` requests `/iam/access-bindings` for the exact Agent. It
collects distinct Role IDs and skips `/iam/roles` if there are none.
`roleQueries` splits the IDs into batches of at most 4,000 encoded characters.
The panel reads one batch at a time and displays grants only after all reads
succeed. A refusal stops the sequence after one audited `403`.

A policy `403` hides the
panel and the tab, opens Configuration, and leaves the other panels usable; a current `401` retains global
session expiry. The panel is built once per page. A return to the tab reads the
policy again, with the controls disabled, so a `403` after
administration ends takes the same path. **Retry** first rereads the
Agent's and the Namespace's permission answers, which are not audited. Agent
detail follows the Agent answer. When the console already settled that the
person lacks Installation administration, the policy is read again only if the
Namespace answer reports it, so administration granted again applies without a
page reload; otherwise the tab gives way to Configuration with no audited read.

The panel filters the binding list to the current Namespace and exact Agent.
It groups and sorts the rows by subject kind and ID. The panel reads Role
permissions from the loaded list. The Principal badge shows `administer` before `interact`.
Only the direct grants count here. Expand a row to inspect Role names and exact Agent
permissions. If a Role
is unavailable, the row still provides the Role and binding IDs.

If it lists a human Principal, the panel requests the optional names for the
exact Agent. The route in `apps/controller/src/http/auth-routes.ts` uses the
existing human account read guard, then checks read access to that Namespace and
Agent. When request auditing is enabled, the Controller records the result
without including the display names.
`packages/occ/src/state/human-authentication.ts:readAgentAccountNames` holds the
current actor session and policy during the read. The Namespace and Agent reads
use that same PostgreSQL transaction. The name query joins enrolled accounts to
exact bindings by Principal ID. The Console replaces labels by ID and shows
the full ID inside each named row. The rows keep their order and disclosure
state. If the name is absent or the read fails, the summary shows the full ID.

### 2. Serialize Role and binding writes

`apps/controller/src/console/agents/access.mts:ensureGrant`

Before a share or removal, `mutate` calls `readPolicy` to list all Namespace
Roles and bindings without filters. **Chat** selects `interact` by default.
**Native administration** selects `administer` and requires acknowledgment.
The panel first ensures a `read` binding on the exact Namespace. It then
binds `read` and the selected action to the exact Agent. Role reuse requires
the same Namespace and permission set. Binding reuse also requires the same
identity, Role and exact target. Other grants stay in place.

The panel rejects a subject that is not a `prn_`
Principal ID, such as an email, before any request, and reports a `404` during a
share as an unknown Principal ID. The server validates the supplied subject and
resource on each write. Confirmed progress survives later failure; unknown
results disable mutations until **Retry** loads the current grants. Readback is
configuration evidence, not a historical receipt, and never triggers a write.

### 3. Hold the page while writes run

`apps/controller/src/console/agents/detail.mts:renderAgentDetail`

Each request belongs to the page and stops when the page goes. So while a share or
removal runs, the panel's `onWriting` callback has Agent detail hold version and
page changes, as it does for a draft's writes. The held changes are the Versions
rail, Create new version, version links, ← Agents, the sidebar, the Namespace
selector, Back and Forward, the header's Refresh, and the page's own reloads. The
page shows "This page stays open until sharing finishes." Tabs still switch. After
Delete replaces the page with its deletion row, a write still in flight holds the
page and its note shows above that row. The page's `setWriteInFlight` check, which
also covers a draft's writes, makes `beforeunload` in `console.mjs` ask before a
reload or tab close. The hold ends when the last request settles. At worst that is
five requests of up to 15 s each, about 75 s. Session expiry and sign-out still leave.

### 4. Remove one explicit binding

`apps/controller/src/console/agents/access.mts:renderAgentAccess`

The binding's Actions menu opens a confirmation with the subject ID, Role,
and Agent. For a named Principal, it shows the account name and full Principal
ID. Cancel closes the confirmation. Confirm sends the removal request
for the selected Agent binding. The request client's existing
success envelope handling also accepts the API's empty `204` deletion response.
The panel retains discovery grants and explains other possible access sources.

## Debugging and Verification

- A `403` on the policy reads hides only the Access tab; check Installation
  administration before treating a missing panel as a console fault.
- After an uncertain write, select **Retry** and inspect the direct
  grants before submitting again. A present binding does not prove an earlier
  request's outcome.
- Share Chat with a new person. Check for Agent `read` and `interact`,
  and no `operate` or `administer` in the new Role. Share Native administration
  and confirm that both Agent bindings remain.
- The real-runtime sharing case is described in
  [gateway routing tests](../../testing/kubernetes.md#native-gateway-sharing).

## Related docs

- [Return to the parent flow](../platform-console.md)
- [Agent editing flow](agent-editing.md)
- [Namespace IAM policy flow](../namespace-iam-policy.md)
- [Sharing procedure](../../guides/console/agent-sharing.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-16 15:07: Trace Chat and Native administration grants. (authoring-run/4bf6ab40-e9ff-4701-a5f7-bc966d230537 - 469fbe5cfeeb18a2da04515dc0710d992338d100)
- 2026-12-14 23:41: Trace direct grant reads and Retry after an error. (authoring-run/fa2cd8e4-72d0-4a9c-8184-b3ff430c5d98 - f4ba5878a0c0fa407e3a2e3a8121f9e51833e489)
- 2026-12-11 19:19: Show the full Principal ID in the removal confirmation. (authoring-run/b796cdf2-c3f8-497f-b267-279366f0ed1f - 65346cfd5cbe8c6a36c6090c4d82ea4fecb5d308)

- 2026-12-11 19:01: Trace direct grant order and the Principal ID fallback. (authoring-run/f94c5693-8758-4ad3-b1b0-becec5479fb6 - f34adf4aa8a1832d55421bd8a5b00a07d5a5213d)

- 2026-11-30 12:04: Keep the Agent display-name lookup on one PostgreSQL connection. (authoring-run/20c26c8a-3fa0-4114-a97a-47954a3fa649 - 7516c54d332e44e1134a68c8ca44d44b646b5019)

- 2026-11-21 15:09: Trace the guarded projection of display names for direct Agent bindings. (authoring-run/6d459aff-2bf8-4fc9-93a2-dbee9d95af08 - e3f69552f091c4622fe473e41f65da3ab234d463)

- 2026-11-21 14:43: Document direct grant grouping and the limits of the roster labels. (authoring-run/ec2d41b6-97b8-46da-a59f-ec9aed3988c4 - b0da800df32dc5311524ef462b5c94a3cbe0264e)

- 2026-09-28 01:39: Move the sharing trace out of the parent and editing flows to keep them within the length limit. (authoring-run/462d5207-c3a1-4203-af4a-8db2551ccb9a - 4f32ebbca5d699296a142dfbd34c8ec46844fce7)

- 2026-09-23 22:29: Receive main; consolidate the sharing trace. (01a0b0e4-839a-71b3-9ec1-3b1000b5d06a - 3bf606bfda107ada7e32a941c161aa0fdcbafd92)

- 2026-09-23 10:11: Trace sharing, removal and uncertain outcomes. (authoring-run/2dbd0778-19ef-4616-a799-abcfcba888e4 - ba03f19e950577141837c02dda37112fd3377dc5)
