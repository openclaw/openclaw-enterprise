# Manage Secrets in the console

Open **Credentials** in the sidebar and select a Namespace. In the Secret library, search by name or ID,
or select **Refresh** to reload metadata. The list contains only Secrets you may
read. Values are never returned. A ready Namespace is required to create or
replace a value; ask an administrator for the exact operation permissions.
Without Secret `create` in the Namespace, **Create Secret** is disabled and a
note under it says so.

## Register a Google OAuth client

As an Installation administrator, open **Credentials → Connection templates**.
On the **Google OAuth** row, choose **Register client**. You can register an
existing Google client even when the template shows **Setup required**.

Check the issuer and **Template token URL**. Enter the client ID and secret
from Google, then choose **Register client**. Add another token URL only if
you trust it to receive this client’s credentials. You cannot edit the URL
list after registration. Compatible templates can reuse the client.

Before anyone signs in, configure the callback. You can also do this first
if you need the URL to create your Google client.

1. Choose **Edit** on the Google OAuth row.
2. Review the issuer and OAuth URLs. Leave **Use shared callback URL** off
   unless the provider returns the exact issuer in `iss` on every authorization
   response, including errors. Expand **API destinations** and include only
   hosts you trust to receive existing accounts’ access tokens. Save the settings.
3. Reopen **Edit** and copy the **Callback URL**.
   If you see **Public origin required**, have the Installation operator
   [configure the public origin](../../reference/connection-templates.md#register-the-callback) first.
   Register the exact URL as an authorized redirect URI for your application
   in Google Cloud.

See [Connection templates](../../reference/connection-templates.md) for setup
and account sign-in.

## Create and use a Secret

1. Select **Create Secret** and enter a unique name and value. Names cannot be
   changed after creation. The value is masked; **Show value** reveals only the
   material you entered. Multiline values use LF line endings. Browsers without
   multiline masking support offer a single-line password field and reject
   pasted line breaks.
2. Select **Create Secret**, then close the success message. The value is cleared
   after the request and is never stored in browser storage.
3. Open Agent creation or its **Credentials** tab and select the Secret by name.
   Creating or reading a Secret does not grant permission to use it. Follow
   [Secret binding permissions](../topics/secrets.md#create-and-bind-a-secret).

## Inspect consumers

Select a Secret name to read its ID and current consumers. Agents found in the
subsequent readable Agent list show by name, with their IDs, and link to their
console pages. If an Agent is no longer listed, its row omits the identity and
asks you to reopen the Secret to check again. This does not establish why it is
absent. Configurations, CredentialSources, and pending provisioning
requests show their IDs; manage those references through their supported APIs or
CLI commands. Hidden consumers appear as a count, and incomplete results are
marked. Ask an administrator to inspect references you cannot read.

After following an Agent link, use the keyboard shortcut for browser Back to return to the filtered list; if the Secret is still visible after the list is checked again, it receives focus, and Enter reopens it.

A Secret link on an Agent page opens that Secret here, also when you must sign
in first. A link to a Secret that is not in your list opens nothing. A note says
the Secret may not exist or you may not read it.

## Replace a value

If the credential is exposed, revoke it at the provider immediately and stop
affected workloads.

Before routine replacement, inspect consumers, including hidden or incomplete
results, and resolve missing references with authorized owners. Follow
[Update and redeploy](../../reference/drivers/kubernetes-secret.md#update-and-redeploy)
before changing a value or invalidating a credential at the provider. Record
which running Agents should resume. Preserve work that must survive a routine
stop or redeployment. If coordinated shutdown is needed, arrange recovery,
stop the affected running workloads and wait for shutdown first.

Select the Secret, then **Replace value**. Enter the replacement and confirm.
The ID and bindings remain stable. The old value is never loaded into the form.
Without Secret `update` on it, **Replace value** is disabled and the dialog says
so; without Secret `delete`, **Delete Secret** is too.

Review affected drafts, deploy only the intended Agents and verify each workflow.
Where credentials can overlap, verify replacement use before routine revocation.
Active Slack credentials use Credential Sources instead of Namespace Secrets.

## Delete and recover

Open an unreferenced Secret, select **Delete Secret**, and confirm **Permanently
delete Secret**. Deletion cannot recover the stored value. It does not revoke the
credential at its provider or erase values already delivered to workloads.

Known references disable deletion. The API checks again when deletion is
submitted, so a concurrent reference can still block it. Close and reopen the
Secret to inspect current consumers, remove the references at their owners,
then review a new confirmation.

A permission refusal clears the entered value and disables submission. Ask an
administrator for access, then refresh. Storage failures show a request ID when
available. An **Outcome unknown** message means the write may have applied:

- After creation, close the form and refresh the list. A missing name does not
  prove that creation failed. Ask an authorized owner to inspect the Namespace
  before creating another Secret.
- After replacement, verify which credential the consumer used, for example
  through its non-secret ID at the provider. A consumer can still hold an older
  copy. Metadata or a successful request alone cannot confirm replacement. Leave
  the outcome unresolved if you cannot identify the credential used.
- After deletion, use **Check deletion status**. A failed or denied read cannot
  confirm removal.

Requests are never automatically repeated. Pending requests block dismissal and
in-console navigation. Closing a form, changing pages, or session expiry clears
entered material.
