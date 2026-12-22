# Choose repository access in the console

Repository choices for [Create Agent](create-and-deploy.md#create-an-agent) and
the **Repositories** tab of a new version draft: discovery, access levels, policy
checks, and recovery after a failed or rejected save.

## Discover and select repositories

With [Console-managed GitHub access](../../guides/repository-credentials.md#assign-repositories),
an Installation administrator assigns the Client and GitHub account first.
An Agent editor can then choose repositories within the Namespace assignments.

Under **Selected repositories**, use **Git access for all selected repositories**
to choose **Read-only Git** or **Read/write Git** once for the whole list.
Write is available only when every selected repository allows it and their
pull request creation permissions match. Otherwise, the Console explains why
only Read is available. The Console saves only the repositories in that list.

The first selection starts at Write when allowed, otherwise Read. Adding or
restoring a repository keeps an existing Read choice. If its limits require
Read, all selected repositories use Read. Removing it does not restore Write;
choose Write explicitly when it becomes available.

**Undo** restores the removed selection. If you keep the same account and
Client, selecting that repository again in the same picker keeps a narrower
Read choice. **Create Agent** keeps that choice across **Refresh** while the
draft retains the account and Client. Changing either clears your choices.
Refresh also keeps the active shared choice. A removed repository's remembered
Read choice does not replace an explicit Write choice for the selected list.
On an existing Agent, **Refresh** reloads saved access and can discard unsaved edits.

See [GitHub access levels](../repository-credentials/access-levels.md#console-managed-access)
for the permissions each choice grants.
If a name or permission changes, refresh and review the selection before deployment.
When an Agent already has a versioned GitHub assignment, the Console checks it
before a repository Save or Clear. If the preflight finds a change, the Console
offers **Reload draft** without sending an update. Otherwise it sends the saved
assignment version. If the assignment version changes before an authorized save
completes, the server returns `409 RESOURCE_CONFLICT`. This includes another
editor saving the same removal or an administrator reassigning the same account.
Select **Reload draft**, review the current assignment and approved choices, then
decide what to save or clear.

Leave repositories unselected for a model-only Agent, including when a Git
Credential Proxy is configured. Selected repositories require approved access
and their configured enforcement.

When eligible **Per-repository access** choices are available and none is selected,
**Create Agent** warns if it will request deployment without a repository policy.
Select a repository to **Save Agent draft** with its access instead. Saving a
draft does not deploy it.

To add [native Git](../sandbox-policies.md#source-backed-native-git) to an
existing Dedicated Agent, save the GitHub App Client and access for each
approved repository.
Complete **Stop** for an active managed revision, then deploy.
OCC uses or creates the Source during deployment.

Repository discovery is independent of model authentication. Small catalogs offer
**Add**; larger ones support search and paging.
Suggestions favor repositories you recently saved in this browser and Namespace,
then sort alphabetically.

If there are no approved repositories or a search has no matches, ask your
Namespace operator about missing repositories.

For configured Git, **Default repository access** starts at **Contributor** for code pushes, PRs,
and issue management. Choose **Read-only**, or customize Contributor to turn off
issue management. Added repositories inherit the default; expand a repository card
to choose a custom level or **Use Agent default** to restore inheritance. Custom choices stay
fixed when the default changes, even if they matched it. Invalid combinations stay
visible and must be repaired or removed before saving. Overrides never widen silently.

The server resolves selections against current Namespace policy on save and
deployment. For configured Git, see
[access levels](../repository-credentials/access-levels.md) for token permissions,
merges, and the API contract. Edit saved drafts in **Open draft** >
**Repositories**; saved versions stay unchanged. Save or cancel edits before
navigating away; returning to the tab can refresh the session and discard them.
While a repository save is pending, **Account → Settings** keeps the editor open
and asks you to wait. After a successful save, Settings opens normally.
An interrupted save may complete; inspect the saved draft before retrying.

A GitHub permission can change while the account assignment stays the same.
If the Console says repository access was not saved, it keeps your edits.
**Cancel** discards your edits and reloads the draft. Before you save again,
check the GitHub account and review its current repository choices.

Failed rediscovery keeps unsaved repository choices for retry and
navigation in explicitly selected Preset forms.
**Create Agent** stays blocked until discovery succeeds and filters choices against
current policy, except in the fallback states below.

After `503 REPOSITORY_OPTIONS_UNAVAILABLE`, or when the Installation has no
repository settings (`meta.notConfigured`), **Create Agent** can proceed without
repository bindings if no selections remain. When guided provisioning is available,
it can still request immediate deployment. Remove retained selections to continue.
The **Repositories** tab offers **Save** only for an edit that removes every
repository, which drops stale bindings. Other failures, including generic `503`,
throttling and connection errors, block both writes and offer retry. Denial and
Namespace lifecycle conflict remain distinct. Each subsequent write rechecks
authorization.

When **Recover from a rejected Agent save** asks you to reload before retrying,
choose **Reload repository choices**. The Console keeps the saved Configuration,
clears the search and returns to the first page. After reload succeeds, open
**Repositories** to review the current Namespace choices.

- With **Access profiles**, reload clears selections and resets
  **Default repository access** to **Contributor**. Select the repositories again
  and check each access level, especially if you previously chose **Read-only**.
- With **Per-repository access** or a Console-managed GitHub account, reload
  keeps your selections. Check them against the current limits. Fix or remove
  invalid choices.

Retry requires at least one approved repository. To continue without repositories,
choose **Start a new draft**. The Configuration remains saved. If reload fails,
creation stays disabled and the Console shows the Configuration ID.
An expired session returns you to sign-in.

## Use a configured GitHub repository token

In a saved Agent draft, select **GitHub repository token** under **Repository
access mode**. The picker lists repositories whose configured Source you can
read. The editor and Agent service principal need Source `operate` to save.
Select repositories with the same Source and registry permissions. Each repository
keeps its own Read or Write ceiling. To switch to GitHub App access, remove
the PAT repositories before saving. See [the setup procedure](../../guides/repository-credentials/repository-token.md).

## Use repositories and Slack on the same Agent

Select **Codex**, **Dedicated**, the approved repositories and an explicit access level.
Configure Slack and select its saved token Credential Sources in the creation form, then
choose a compatible model-authentication source. **Per-repository access** saves
the Agent and its access as a draft for review before deployment. With **Access
profiles**, supported provisioning, and successful discovery, **Create Agent**
follows setup and deployment. The worker creates Configuration and Agent, grants
final Secret access, and provisions transport credentials.
Check that the returned Agent revision belongs to this Agent and retains its repository
selections. An ordinary draft requires model and channel credential setup and **Deploy new version**
from its detail page.

Operators must prepare the
[repository installation](../../guides/repository-credentials/installation.md),
Namespace approvals, runtime images, networking, model credential and exact-Agent
grant, plus a Slack app with Socket Mode and channel membership. Slack requires a
[channel proxy](../drivers/kubernetes-compute/networking-and-isolation.md).
Verify this Agent and version: admission proves neither channel connectivity nor
repository operations. Repository permissions do not change Harness filesystem or
approval policy; review both before demonstrating edits.
