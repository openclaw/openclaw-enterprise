# Teams channel editor workflow

Use **Components / Channels / Teams Editor** to inspect app and tenant IDs,
the app password Credential Source picker, channel mentions, and personal-message policy.
Change the personal policy to Allowlist, add an Entra object ID, save, reopen,
and inspect native Configuration. Channel access must retain its separate rules.
Open **Teams Inherited Channel Access**: the channel people show the
personal-message list with an inheritance hint. Editing personal people updates
them. Save a SharePoint change and confirm native Configuration has no
`groupAllowFrom`; change the channel people and the hint disappears. Set the
personal-message policy to Open: channel access keeps its people and a status
says it is now set separately.

In **Teams Channel Access Conflict**, both lists show the same person after
**Reload draft**. Add a second Entra object ID to personal messages. Check that
the channel list still shows one person after saving and reopening. A Bot
Framework ID such as `29:example` must not appear as an exact ID to add.

In **Teams Editor**, remove **General** and select it again. Change **SharePoint
site ID** and save. In **View native Configuration**, check that the Team keeps
its group UUID and denies `exec`. The channel keeps its prefixed ID and denies
`write`. Reopen the editor, clear the site ID and save to remove
`sharePointSiteId`. Read the storage and organization-link explanation.
An empty value must not block text-only Teams configuration.

In **Teams**, change only **SharePoint site ID** and save. Check that the native
Configuration keeps the `msteams:` prefix on the Team key and both tool rules.

In **Teams No Channels**, change only **SharePoint site ID** and save. In
**View native Configuration**, check that the Team still denies `exec`, its
`channels` map is empty and `groupPolicy` stays `disabled`.

In **Teams Inherited Group Policy**, **Enable channel conversations** starts
unchecked. Change only **SharePoint site ID** and save. Check that
`channels.defaults.groupPolicy` stays `disabled` and `channels.msteams.groupPolicy`
stays absent. Enable conversations and save to set the Teams policy to `allowlist`.

In **Teams Inherited Allowlist**, leave the channel list empty. Change only
**SharePoint site ID** and save. Check that `channels.msteams.groupPolicy` stays
absent and **Enable channel conversations** stays checked when you reopen the editor.

Also inspect **Teams Missing Source**, **Teams Unsupported**, and
**Teams Read Only**, **Teams Sources Loading**, **Teams Save Denied**, and
**Teams Save Pending**. Missing credentials prevent deployment; advanced native
settings remain inspectable and cannot be flattened by the editor. In **Teams
Unsupported**, open native Configuration JSON and confirm the sender allowlist
remains without a Team map; **Edit Microsoft Teams** stays disabled. Deployed
versions have no mutable editor. The shared channel transaction provides loading,
error, permission, and outcome-unknown states; Teams uses the same transaction.

Teams people and channel lists use the same directory field as Slack: chips for
saved IDs, a search box that also accepts exact IDs, result pages, and keyboard
selection. See [Slack directory](slack-directory-workflow.md) for those
mechanics. Inspect **Teams Directory Channels** and **Teams Directory Members**.
Paste a Team link, search Engineering, select it, choose specific people, search
Sam and select that member. Set personal messages to Allowlist and choose Alex.
Save and reopen: native IDs persist; paste the Team link again and the saved
chips show names. Check that changing Team, app, tenant or Source prevents old
search results from becoming selections.

Inspect the directory failure states. Each keeps saved selections and exact-ID
entry:

- **Teams Directory Denied**: missing Team consent names the Microsoft permissions.
- **Teams Directory Refused**: the message names the missing Credential Source operate grant.
- **Teams Directory Not Enabled**: says Teams directory lookup is not enabled for
  this installation.
- **Teams Directory Request Rejected**: names the app ID, tenant ID and Team
  reference, not directory egress.
- **Teams Directory Loading**, **Teams Directory Empty** and **Teams Directory
  Missing Source**: loading, no matches, and the setup hint before search can run.

These are simulated UI fixtures. They do not prove Microsoft credentials,
persistence, deployment, callback authentication, or actual Teams replies.
See [Teams verification](../../docs/testing/teams.md) for integration checks.
