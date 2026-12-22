# Share an Agent with an existing person

Grant chat or native administration on one Agent. You need Installation
administration and the person's existing **Principal ID**. The Console cannot
create or search for accounts. See
[Agent sharing](../../reference/console/agent-sharing.md) for the exact grants,
runtime prerequisites, and limits.

## Share the Agent

1. Open **Agents**, select the Agent, and open its **Access** tab.
2. Enter the existing person's **Principal ID**.
3. Under **Access level**, keep **Chat** for browser and HTTP chat. For full
   access to the native admin UI, select **Native administration** and check
   the acknowledgment. This option alone does not grant HTTP chat.
4. Review the access. Both options allow discovery and reading the Agent's
   details and permitted workspace files. Recipients can see shared conversations
   and use tools with the Agent's permissions.
5. Choose **Share Agent** and read each reported step. Sharing adds grants.
   Choosing **Chat** leaves existing administrative access in place.

The page stays open while sharing runs, usually for seconds and at most about
75 seconds. You can switch tabs. Reloading or closing the tab asks first.
Signing out or session expiry still closes the page.

When [browser access](../../reference/agent-native-admin.md#who-can-open-it) is available,
ask the person to open the running Agent and choose **Open chat** or
**Open Agent UI**. On a successful connection, the Gateway creates or
reuses the [native profile for their Principal](../../reference/agent-native-admin.md#native-authority-and-drift).

## Recover from a failed or uncertain share

If a later step fails, earlier confirmed Roles or bindings remain. Select
**Retry** beside the error to check your permissions and reload direct grants.
This does not repeat the change. Inspect the grants and submit again only if
needed. Current grants cannot confirm what happened to an unanswered request.

## Remove a direct grant

Under **Direct Agent grants**, find the person's account name or Principal ID.
Expand the row to compare each binding’s Role and permissions. Open the
binding’s **Actions** menu and select **Remove binding**. Check the full
Principal ID, Role, and Agent in the confirmation before removing the binding.
Namespace discovery remains. To end chat through OCC, remove all effective
`agent:interact` and `agent:administer` grants. Check other direct grants,
Group memberships, and wider bindings. Review [separate Gateway access](../../reference/drivers/kubernetes-compute/gateway-authentication.md)
as well. Removing a binding leaves the account, Agent and Roles intact.

People without Installation administration do not see the **Access** tab. If a sharing policy read is denied, the tab is
hidden and the page opens **Configuration** with a note that says why. Their
other Agent controls remain governed by their own permissions.

## Related

- [Understand the Agent detail page](agent-details.md)
- [Native admin UI access](../../reference/agent-native-admin.md)
