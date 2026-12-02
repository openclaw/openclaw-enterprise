# Platform console

Open `/console/` on your OCC address to manage Agents, Namespace Secrets, and supported Slack settings,
workspace files, and credentials. Authorized operators can also open an Agent's
[native admin UI](#open-the-native-admin-ui). The console has no rollback, live
runtime health, or browser chat through OCE.

See [Create and deploy Agents](console/create-and-deploy.md) or
[Understand Agent detail](../guides/console/agent-details.md). Operator setup and
runtime checks belong to the [deployment guide](../guides/deploy.md).

## Start and sign in

If the Console says it could not load, click **Reload page** to try the same
address again. If it stays on the loading screen without that button, use your
browser's Reload command. The Console does not automatically reload the page.

Enter your provisioned account email and password, then select **Sign in**. Public
signup, single sign-on, and self-service password recovery are unavailable; ask
your administrator for an account or password reset. A wrong email or password
always gets the same message. Other sign-in failures say what to do: wait the
time shown after too many attempts, try again shortly when sign-in is unavailable,
or open the console from its configured address when the API refuses the
browser origin. For your own
Installation, see the
[quickstart](../guides/quickstart.md#open-the-platform-console) or
[deployment guide](../guides/deploy.md#open-the-platform-console).

The console uses [session cookies](authentication.md); it never stores tokens or
accepts service keys. Expiry clears private content and drafts. Sign in again to
return to the validated page after access checks.
See [sign-in destinations](authentication/external-sign-in.md#console-sign-in-destinations).

## Customize deployment branding

Operators can replace the displayed product name, logo, browser icons, and semantic
colors with a mounted [theme bundle](console/theming.md). See
[Apply a console theme](../guides/deploy/console-theme.md) for deployment steps.

## Identify the control-plane build

With **Debug mode** enabled in Settings, the sidebar wordmark shows the first eight characters of the
running OCC image's source commit, or **dev** for builds without metadata; hover
for the full commit. Published images bake their source commit into the console
HTML.

## Browse and select a Namespace

**Credentials** lists Namespace Sources and Secrets; administrators can open [Connection templates](connection-templates.md). **Refresh** rereads. Configure models during creation. [Experimental Backends](backends.md) stay hidden. Namespaces open Agents.

| Page          | Scope and permission                                                                                                 |
| ------------- | -------------------------------------------------------------------------------------------------------------------- |
| Agents        | Selected Namespace; Namespace `read`, then exact Agent `read` filtering.                                             |
| Secrets       | Selected Namespace; Namespace `read`, then exact Secret `read` filtering.                                            |
| Sources       | Selected Namespace; Namespace `read`, then exact Credential Source `read` filtering.                                 |
| Namespaces    | Installation-wide collection filtered by exact Namespace `read`.                                                     |
| Observability | External [`observability.url`](configuration.md#installation-startup-configuration) link; Installation `administer`. |

[Create a Namespace](../guides/console/create-namespace.md) explains creation and recovery.
[Delete a Namespace](../guides/console/delete-namespace.md) explains the trash
control, cleanup blockers, and deletion recovery.

The Console uses light appearance and OCC-served fonts. Navigation focuses
destination headings. **Open navigation** opens a mobile drawer that scrolls
independently and holds the page until closed.

Click an Agent name or empty row area for details. Version links and Stop or
Delete buttons retain their actions. In **Search Agents**, Enter opens a single
match. Down Arrow focuses the first name. Up and Down browse, Enter opens, and
Escape returns to search. Escape there clears the query. Agent headers show
**Agent details** until an authorized read supplies the name.

When you return to **Search Agents**, a 5xx response without `Retry-After`
hides rows and moves focus from search to **Retry**. Press Enter to retry.
A successful foreground check restores focus and selection unless you changed
accounts, pages, the query or focus. Background checks defer focus until then.

While a Namespace provisions, the Agents list checks every ten seconds. If the
Namespace disappears, the Console removes Agent rows and row feedback, disables
Create Agent, closes row confirmations and focuses Search Agents. The unavailable
status replaces empty-list messages. Submitted requests report acceptance, refusal
or unknown outcomes without Agent names, IDs or replay. Session expiry requires
sign-in. Clearing search cannot restore rows.

**Back to Agents** can restore your place. Retained views stay visible but
inactive during rechecks. **Still checking…** appears after one second. A slow first visit
to the list shows **Loading…**.
**Refresh** reloads the page. Refocusing an unchanged page preserves edits,
Slack searches, focus and the Namespace selection. On phones, focus in the
open drawer moves to **Open navigation**. Views belong to one account, session,
route and Namespace. Sign-out, session changes, exit or Backend denial clear them.

A previously shown Configuration denial can leave Agent metadata visible after
reload and refocus. Refocus still checks current access. If the read before a
channel Secret save is denied, the Console clears the binding controls and keeps
the failed attempt's message. No save is sent. After access is restored, use
**Refresh** to read saved state before retrying.

On return to an Agent tab, the Console checks access again. Actions such as
**Delete Agent** and **Save Configuration** need fresh permission, even if the page
rebuilds. A failed Agent read that hides unconfirmed details shows **Still
checking…** immediately during pending checks. A temporary detail read error can
trigger one automatic retry. If the read still fails, the Console shows a warning.
**Retry** checks access after any server retry delay. A successful check can restore
the view and your place.

The Namespaces page omits the **Namespace** selector. **Sign out** is in the
account menu and under **Settings**.

Navigation, reload and Back keep `?namespace=<id>`. **Namespace unavailable**
means the Namespace is missing or inaccessible. On Namespaces,
**Choose a valid Namespace** updates the URL in place.

Opening a page or refocusing the Agents list disables the selector and hides
its choices until access checks finish. Refocusing Agent details leaves it
available. Switching cannot grant access. Agents and Namespaces explain
how to get access.

Switching Namespaces from an Agent hides its details and focuses the **Agents**
heading. Focus can return to the row you last opened in the new Namespace,
unless you moved focus or the row disappeared. Switching from Create also
opens **Agents**. Global pages stay open, even without Namespace access.

## Inspect build and runtime images

Open **Settings → Browser preferences** and turn on **Debug mode**.
The sidebar shows the full OCE source commit and per-container image
observations for readable Agents in the selected Namespace. Turn it off in
Settings to hide diagnostics and stop new image reads. **Refresh** retries
unavailable metadata and updates the snapshot.
[Debug sidebar fields](console/debug-fields.md) defines every field, Docker and
Kubernetes differences, inspection scope, and unavailable states.

## Manage Namespace Secrets

In **Credentials**, view Secret metadata and consumers, create Secrets, replace
values, or delete unreferenced Secrets.
Creation needs collection `secret:create`; replacement and deletion need exact
`secret:update` and `secret:delete`. Read access does not grant mutation or use.
The API authorizes each operation; a refusal disables the submitted action.
Names are fixed, values remain unreadable, and entered material is never saved
in browser storage. Consumer counts retain read-permission and truncation limits.
On return, the Console can restore the library search for the same session and
Namespace. **Refresh** clears it.

Follow [Manage Secrets in the console](../guides/console/secrets.md) for procedures,
replacement delivery, deletion effects, and uncertain-write recovery.

See [Managed static Sources](credential-sources/managed-static.md#console) for creation and reuse.

## Agent creation and deployment

Dedicated provisioning waits for first activation. If the first deployment fails, Create links
to the original Agent and version. If a newer deployment takes over, Create explains the change and
stays open without a deployment link. Ordinary creation saves a draft. Provide model
and channel credentials when prompted, then select
**Deploy new version**. If the Compute Driver requires them, OCC generates
missing connection credentials during that first deployment.
See [Create and deploy Agents](console/create-and-deploy.md) for the full
workflow, [Namespace status](namespaces.md#lifecycle) rules, channel constraints, and partial-write recovery.
Plugin selections follow the API's Agent create/update contract: an omitted map
is preserved, `{}` clears it, and deployment startup reports unsupported catalog
or policy choices.

<a id="inspect-detail-revisions-and-channel-drafts" class="anchor-alias"></a>

## Inspect detail, versions, and channel drafts

Agent detail tabs, drafts, deployment details, diagnostics, authentication,
versions, and the Slack channel editor are described in
[Inspect Agent detail, versions, and channel drafts](console/versions-and-channel-drafts.md).

## Stop and resume an Agent

Select **Stop Agent** or its row icon to review the effect. Check the Agent name
and ID before confirming Stop or Delete. Stop requires exact Agent `operate`. It requests shutdown while
retaining version history, credentials, gateway state, and workspace files.

An accepted request means shutdown was queued; the list row shows **Stop
requested**. **Refresh stop status** rereads the Agent's desired state and
selected version without probing the runtime. After Stop, **Request Stop
again** confirms a new stop intent, even without a selected version, but not
when you can read no version, as before a first deploy (the list then shows no
Stop icon). That does not prove cleanup finished.

To resume, open **Open draft** and select **Deploy new version**. See
[Stop and resume](agents/deployment.md#stop-and-resume) for worker lifecycle and
preservation.

## Delete an Agent

Select **Delete Agent** or the Agent's list-row Delete icon, then **Permanently
delete Agent**. Exact Agent `delete` is required; `read` or `operate` is
insufficient. Deletion removes the Agent, its versions, and its workspace data.
Namespace Configurations and Secrets remain; see
[Agent deletion](agents.md#deletion).

**Refresh deletion status** follows asynchronous cleanup. When the API confirms
the Agent is gone, the console returns to that Namespace; meanwhile its row shows
**Deleting**. A deleting Agent keeps **Request deletion again** behind
confirmation. Failed cleanup can be replenished; queued or running cleanup is
unchanged. A refused repeat explains the API's retry ownership.

Missing access disables a row icon with a reason. Denials remain visible; the
console never resends either write. After an uncertain result, the action stays
blocked until a status read succeeds or, in the list, until **Refresh**.

## Failures and logout

An authorized empty list differs from a failed read. Access denials, unavailable
dependencies, missing resources, and network failures clear affected rows and
offer recovery. A denied Namespace list or draft Configuration read, and a control
disabled for lack of access, names the grant the API checks, such as Agent operate
to stop an Agent or AgentRevision read on each new version. A refused save says so and
lists the grants the save checks, such as "Save was refused: your access does not include
saving this Configuration." Other denials of your own permission, such as a recheck of an open
Agent or a Slack lookup, show the API's sentence naming the missing grant; denials send you to
an Installation administrator, who grants access. A version link the page cannot list says the
version does not exist or your access does not include it, because a reader granted read per
version cannot tell the two apart.
After startup authentication fails, the Console tells readers without Agent update
which grants they need and who grants them. Choosing another authentication source
requires Agent update. Replacing a Secret value requires Secret update on that Secret.
A refusal the API explains, such as an invalid field, a name already in use or a
lifecycle change, shows the API's sentence; a rate limit says how long to wait.
The console also shows named dependency refusals, recorded deployment and policy
outcomes, and field errors, with each setting as a dotted path. A generic answer,
such as an unnamed outage, gets the console's own sentence: what failed, and who to
ask if it continues. Include the displayed **Request ID** when you report an API
failure. A current protected `401` clears private
content and closes open channel editors and harness authentication controls.
Interrupted response bodies and request deadlines keep the interrupted-read
recovery path. View cancellation does not show a new failure, and a failed
response never automatically retries a mutation.
Backend discovery shows only configured IDs and types; see its
[limits](backends.md#read-configured-backends).

Logout immediately hides private content and stops pending reads. The console
returns to login once sign-out succeeds or a session check confirms no session.
If it cannot confirm logout, it shows a blocking error with Retry; the server
session may not be revoked.

## Set initial workspace contents

The create form's **Workspace files** section contains editable OpenClaw defaults
for `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, and `USER.md`, as complete rendered
templates: keep or replace each, or clear a field for an empty file.
Textareas submit LF newlines. The form submits all four fields, including unchanged values,
for application before the first deployment runs.

Creation stages these inputs privately; the live workspace editor becomes
available after deployment. Staged inputs on an undeployed Agent have no editor;
to correct them, delete the Agent ([Delete Agent](#delete-an-agent) or the API)
and create it again. If creation reports that defaults changed, reload the form
and review them before resubmitting. See [initial contents](agents.md#initial-contents-at-creation)
for the release binding, limits, and deployment failure behavior.

## Edit workspace files

Open **Workspace files** on an Agent to load the same four files from the live
workspace, not the Configuration draft or a browsed AgentRevision. Loading needs
a selected version and a reachable gateway; selection does not prove access.
Files are not copied into a Configuration or version.

Each file has **Save** and **Reload**. Save creates or replaces that file through
the [workspace file API](agents.md#workspace-files), within its 16 KiB UTF-8 and Unicode limit.
Loading requires Agent `read`; saving requires `operate`. The last writer wins.
Reload replaces unsaved edits. The editor uses LF: loading a CRLF file does not
enable Save or rewrite it, and saving an edit writes LF.
When you reopen a draft, the editor warns if the file changed since editing began.
Matching the latest file contents clears the warning and disables Save.

A failed write keeps the editor contents. If the outcome is unknown, use **Check save**
to read the current file and keep your edits. Use **Reload** only to discard them.
Follow the [workspace file recovery steps](../guides/topics/workspace-files.md#if-files-cannot-be-loaded-or-saved).
If the check fails, **Save** stays disabled. The editor never retries a write automatically.
Each file saves independently.
For an unavailable gateway, follow the
[workspace access setup](../guides/deploy/workspace-routing.md#agent-workspace-files).

## Open the native admin UI

When [Agent native admin UI access](agent-native-admin.md) is enabled, all Agent
detail tabs, including Configuration and Workspace files, show **Open chat** for chat access or **Open Agent UI** for administration
in the header and its availability information to callers with exact Agent `operate` or `administer`. Chat access uses `operate`; native administration uses `administer`.
It is hidden otherwise, when the Installation disables the feature, and until
the next sign-in or new tab after a denial. The panel reports a stopped Agent
(including before first deployment) as needing to be started, asks you to check
deployment and refresh access when a desired-running Agent has no selected version, and reports when native admin is unsupported. Installation
administrators can [share an Agent](console/agent-sharing.md) with an existing
person.

**Open Agent UI** opens the Agent's selected version in a new tab, even
from a draft or older version. Its visible warning explains that Gateway managed mode restricts
administrative changes by default. OCE deployments can overwrite changes made
while managed mode is off. Use OCE for durable configuration. The tab shares
the console's OCE session cookie through the configured shared cookie parent
domain; native chat or other Agent-host activity does not extend that session.

## Routes

Supported pages are `/console/login`, `/console/agents`,
`/console/agents/new`, `/console/agents/:agentId`, `/console/backends`,
`/console/namespaces`, `/console/secrets`, and `/console/settings`. `/console/` resolves the session
and opens Agents. A page path with trailing slashes opens that page with status `200`, and the
address bar then shows it without them; the query, tab and hash stay. Unknown console paths
return `404` and show a generic not-found page.
See the [request flow](../flows/platform-console.md) and
[local testing](../testing/local.md) for implementation and verification.
