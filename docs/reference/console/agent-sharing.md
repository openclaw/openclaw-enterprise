# Share an existing Agent in the console

Installation administrators can share one Agent with a person who already has an
account. Follow the [sharing procedure](../../guides/console/agent-sharing.md);
this page defines the grants, limits, and uncertain outcomes. See the
[console reference](../console.md) for the rest of Agent detail.

## Grants

The Console grants `namespace:read` on the exact Namespace for discovery.
It also grants a separate Role on the exact Agent. **Access level** selects that Role.

| Access level              | Agent permissions                | Access                                                                                                                                                                      |
| ------------------------- | -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Chat** (default)        | `agent:read`, `agent:interact`   | Open native chat and submit [HTTP turns](../agent-http-chat.md).                                                                                                            |
| **Native administration** | `agent:read`, `agent:administer` | Administer native conversations, settings, tools and accessible credentials, subject to [Gateway managed mode](../agents/gateway-managed-mode.md). Requires acknowledgment. |

Both options allow reading [permitted workspace files](../agents/workspace-files.md#live-file-access).
Both can expose shared conversations, including HTTP turns. Tools can act with
the Agent's permissions. Neither option grants direct OCE permission to update
settings, deploy, stop the Agent, write files or manage automations.

Sharing adds access. A native administrator who also receives **Chat** keeps
native administration and gains HTTP chat. The Console reuses a Role only when
its Namespace and permissions match exactly, regardless of its name. It accepts
a `prn_` Principal ID and rejects an email address before any request. The API
checks the subject and target and reports an unknown Principal ID.

Sharing grants access to an existing OCC Principal. It does not create an OCC
account or a Gateway profile. When an eligible signed-in person successfully
connects through OCC's **Open Agent UI** or **Open chat**, the supported Gateway
creates a native profile for that Principal if needed. It reuses the profile
while native storage is retained. This happens during browser admission, not
for each conversation. The [native profile](../agent-native-admin.md#native-authority-and-drift)
identifies the Principal but does not isolate tools, credentials, files, or
execution.

## Direct grants and removal

On opening or returning to **Access**, the console loads direct bindings for
this Agent and requests only their distinct Roles. It skips the Role request
when there are no bindings. Before sharing or removing a binding, it reads the
full Namespace policy.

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
exact-Agent `administer`. Otherwise **Chat access · interact** means a listed
Role grants exact-Agent `interact`. With all Roles available and neither of
those permissions, a listed Role with `agent:read` gives the **View Agent in
OCC** badge, including when it grants other permissions. **Open chat**
remains in the Agent header when available to the signed-in user. These labels
are not an effective-access report and do not confirm that the Agent UI is
available.

Each binding shows its Role name and exact Agent permissions. For a human
Principal, a Role with `agent:read` and `agent:operate` shows
**View Agent in OCC** and **Stop Agent**. `agent:interact` adds **Chat access**.
The **View Agent in OCC** label requires explicit Agent read. Listing the Agent also requires
Namespace read access. `agent:update` shows **Edit Agent**. **Role and
binding IDs** shows the IDs. **Other permissions** covers Agent actions without
a specific label.
If a Role is missing from the
policy list, its binding and both IDs remain visible without guessing what
the Role grants.

The binding’s **Actions** menu opens the removal confirmation. It shows the
full Principal ID alongside the display name when available. Confirming
**Remove binding** deletes the selected binding and preserves Namespace
discovery. Other direct or inherited grants can still provide access.
OCC retains the accounts, Roles and Agents.

## Failures and uncertain outcomes

Policy mutations run sequentially. Confirmed steps remain visible after a later
failure. After a failed policy read or an uncertain change, **Retry** checks
the caller's permissions and loads direct grants before another change is
allowed. It never repeats a share or removal.
A matching binding proves present configuration, not the outcome of an earlier
request. While a share or removal runs, Agent detail stays on its page: other
versions, ← Agents, the sidebar, the Namespace selector, Back and Refresh wait, and
the page says "This page stays open until sharing finishes." Tabs still switch.
After **Delete**, the note shows above the deletion row. A reload or tab close
asks first, as it does during a draft's writes. The wait ends with the last
request, usually within seconds and at most about 75 s. Session expiry and
sign-out still leave the page. The console omits the Access tab for people who
are not Installation administrators, so it never reads (and the API never audits
a denial of) sharing policy for them; Agent detail, native admission and stop
retain their own authorization checks. An expired session clears the private
view as usual.

## Related

- [Sharing procedure](../../guides/console/agent-sharing.md)
- [Native admin UI access](../agent-native-admin.md)
- [Authorization](../authorization.md)
- [Sharing request flow](../../flows/platform-console/agent-sharing.md)
