# Share an existing Agent in the console

Installation administrators can share one Agent with a person who already has an
account. Follow the [sharing procedure](../../guides/console/agent-sharing.md);
this page defines the grants, limits, and uncertain outcomes. See the
[console reference](../console.md) for the rest of Agent detail.

## Grants

Installation administrators share an Agent using an existing person's Principal ID.
The console reuses or creates Namespace-scoped Roles for `namespace:read` and,
separately, `agent:read` plus `agent:administer`, bound to the exact Namespace and
Agent. Role reuse requires matching scope and permissions, regardless of name.
Namespace read enables discovery without granting child access. The console
accepts only a `prn_` Principal ID and rejects email addresses before submission.
For a share write, a `404` or a `400` naming `/subjectId` or `/resourceId`
reports that the Principal cannot receive access here or the Agent is unavailable.
It does not identify which. Sharing does not provision or search for accounts.

The acknowledgment covers full native administration of the shared Agent,
including its conversations, settings, tools and accessible credentials. This
is not the restricted chat access granted by `agent:operate`. Sharing does not
grant OCE Configuration, deployment, Secret or Agent stop permissions.

Sharing grants access to an existing OCC Principal. It does not create an OCC
account or a Gateway profile. When an eligible signed-in person successfully
connects through OCC's **Open Agent UI** or **Open chat**, the supported Gateway
creates a native profile for that Principal if needed. It reuses the profile
while native storage is retained. This happens during browser admission, not
for each conversation. The [native profile](../agent-native-admin.md#native-authority-and-drift)
identifies the Principal but does not isolate tools, credentials, files, or
execution.

## Direct grants and removal

On opening **Access**, the Console loads direct bindings for
this Agent and requests only their distinct Roles. It skips the Role request
when there are no bindings. Returning to the tab reloads the grants unless
a request is pending or the panel shows an error. Before sharing or removing
a binding, the Console reads the full Namespace policy.

**Direct Agent grants** groups explicit bindings to this Agent by subject. The
console shows the OpenClaw Control Plane (OCC) human account display name when
available, or the full Principal ID otherwise. Two Principals can have the same
display name and still have separate rows. Rows sort by subject kind and ID.
Expand a named Principal's row to see the full Principal ID. Expand any row to
inspect each binding's Role, permissions, and ID. Service Principals, groups,
and other identities appear separately.

The optional name read requires a current human Installation administrator,
the trusted Console origin, and read access to the exact Namespace and Agent.
With guarded human authentication, it returns only stored names for accounts
whose Principal has a direct binding to this Agent. A name equal to the account
email is not shown. The Console does not search for people or list accounts.
A denied or failed name read does not change the grants or the available actions.

For a Principal, **Open Agent UI · administer** means a listed Role grants
exact-Agent `administer`. Otherwise **Chat access · operate** means a listed
Role grants exact-Agent `operate`. With all Roles available and neither of
those permissions, a listed Role with `agent:read` gives the **View Agent in
OCC** badge, including when it grants other permissions. **Open chat**
remains in the Agent header when available to the signed-in user. These labels
are not an effective-access report and do not confirm that the Agent UI is
available.

Each binding shows its Role name and exact Agent permissions. For a human
Principal, a Role with both `agent:read` and `agent:operate` shows
**View Agent in OCC**, **Chat access**, and **Stop Agent**. The **View Agent in
OCC** label requires explicit Agent read. Listing the Agent also requires
Namespace read access. `agent:update` shows **Edit Agent**. **Role and
binding IDs** shows the IDs. **Other permissions** covers Agent actions without
a specific label.
If a Role is missing from the
policy list, its binding and both IDs remain visible without guessing what
the Role grants.

The binding’s **Actions** menu opens the removal confirmation. It shows the
full Principal ID alongside the display name when available. Confirming
**Remove binding** deletes the selected binding and preserves Namespace
discovery. Other grants, groups, and Installation administration can still
provide access; accounts, Roles, and Agents are retained.

## Failures and uncertain outcomes

Policy mutations run sequentially. Confirmed steps remain visible after a later
failure. If the Console rejects the Principal ID before submission, correct it
directly. If a policy request during sharing or removal fails or its outcome
is uncertain, use **Retry** before another change. **Retry** checks
the caller's permissions and loads direct grants before another change is
allowed. It never repeats a share or removal.
A matching binding proves present configuration, not the outcome of an earlier
request. While a share or removal runs, Agent detail stays on its page: other
versions, ← Agents, the sidebar, the Namespace selector, Back and Refresh wait, and
the page says "This page stays open until sharing finishes." Tabs still switch.
After **Delete**, the note shows above the deletion row. A reload or tab close
asks first, as it does during a draft's writes. The wait ends when the operation settles.
Session expiry and sign-out still leave the page.

The Console omits **Access** and skips the policy read if it already knows
the person lacks Installation administration. A `403` when loading or
refreshing policy hides the tab. On the current page, **Configuration** opens
if **Access** is still selected and deletion hasn't started. A `403` during
sharing or removal leaves an error in the panel. Agent detail, native
admission and stop retain their own authorization checks. Session expiry
clears the private view.

## Related

- [Sharing procedure](../../guides/console/agent-sharing.md)
- [Native admin UI access](../agent-native-admin.md)
- [Authorization](../authorization.md)
- [Sharing request flow](../../flows/platform-console/agent-sharing.md)
