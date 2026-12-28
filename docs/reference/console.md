# Platform console

Open `/console/` on your OCC address to manage Agents, supported Slack settings,
workspace files, and credentials. Authorized users can open
[native chat or administration](#open-the-native-admin-ui) in a separate tab.
The Console has no rollback or live runtime health view.
Open [Model providers](drivers/kubernetes-compute/model-provider.md#saved-model-providers)
in the sidebar to browse models before you create an Agent.
Installation administrators manage [directory provisioning (SCIM)](../guides/deploy/scim-users.md) in **Settings**.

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

Open **Account → Settings → Browser preferences** to
[choose System, Light, or Dark](console/theming.md#choose-the-console-appearance).

## Customize deployment branding

Operators can replace the displayed product name, logo, browser icons, and semantic
colors with a mounted [theme bundle](console/theming.md). See
[Apply a console theme](../guides/deploy/console-theme.md) for deployment steps.

Installation administrators can [manage service API keys in Settings](authentication/service-api-keys.md#manage-keys-in-the-console).

## Identify the control-plane build

With **Debug mode** on, the sidebar shows eight characters of the OCC image's
source commit, or **dev** without build metadata. Hover for the full commit.

## Browse and select a Namespace

**Credentials** lists readable Sources. Administrators can also open [Connection templates and Credential clients](connection-templates.md). **Refresh** rereads. Configure models during creation. [Experimental Backends](backends.md) stay hidden. Namespaces open Agents.

| Page          | Scope and permission                                                                                                 |
| ------------- | -------------------------------------------------------------------------------------------------------------------- |
| Agents        | Selected Namespace; Namespace `read`, then exact Agent `read` filtering.                                             |
| Credentials   | Selected Namespace; Namespace `read`, then exact Credential Source `read` filtering.                                 |
| Namespaces    | Installation-wide collection filtered by exact Namespace `read`.                                                     |
| Observability | External [`observability.url`](configuration.md#installation-startup-configuration) link; Installation `administer`. |

[Create a Namespace](../guides/console/create-namespace.md) explains creation and recovery.
[Delete a Namespace](../guides/console/delete-namespace.md) explains the trash
control, cleanup blockers, and deletion recovery.

The Console uses OCC-served fonts. Navigation focuses
destination headings. **Open navigation** opens a mobile drawer that scrolls
independently and holds the page until closed.

**Clear search** refocuses Search; Scope remains.

Click an Agent name or row padding for details. Version links, Stop and Delete
keep their actions. In **Search Agents**, Enter opens a sole match. Down Arrow
focuses the first name. Up and Down browse. Enter opens. Escape returns to
search; Escape there clears it. **Agent details** appears until an authorized
read supplies the name.

The Agents list hides **Create Agent** when Namespace permissions deny Agent
`create`. It hides Stop or Delete when Agent permissions deny that action. If
the server refuses a submitted action for access, the list shows its reason
and request ID, then checks permissions again. The control remains visible
unless the check denies it. The Actions column appears when a displayed row
has a control.

A 5xx without `Retry-After` hides rows and moves focus from **Search Agents**
to **Retry**. Enter retries. **Agents** keeps your search across failed reloads.
Foreground success restores focus and selection unless the account, page,
query or focus changed.

While a Namespace provisions, the Agents list checks every ten seconds. If the
Namespace disappears, the Console removes Agent rows and row feedback, disables
Create Agent, closes row confirmations and focuses Search Agents. The unavailable
status replaces empty-list messages. Submitted requests report acceptance, refusal
or unknown outcomes without Agent names, IDs or replay. Session expiry requires
sign-in. Clearing search cannot restore rows.

**Back to Agents** can restore your place. Back and Forward restore separate
searches. After list errors, **Retry** and **Refresh** recheck access before
restoring that visit's search. Evicted visits start unfiltered. Moving cancels
scroll and focus restoration. Missing rows focus the heading.

Retained views stay visible but inactive. **Still checking…** appears after
one second. Slow first visits show **Loading…**. **Refresh** reloads.
Refocus preserves edits, Slack searches, focus and Namespace selection on
unchanged pages. On phones, an open drawer returns focus to **Open navigation**.
Sign-out, session changes, exit or Backend denial clear views scoped to one
account, session, route and Namespace.

A previously shown Configuration denial can leave Agent metadata visible after
reload and refocus. Refocus still checks current access. If the read before a
channel credential save is denied, the Console clears the binding controls and keeps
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

Switching Namespaces recalls the last Agents search unless its Forward branch
was discarded. From an Agent, switching hides its details and focuses **Agents**.
Focus can return to the last opened row unless you moved or it disappeared.
Switching from Create opens **Agents** too. Global pages stay open without
Namespace access.

## Inspect build and runtime images

Open **Settings → Browser preferences** and turn on **Debug mode**.
The sidebar shows the full OCE source commit and per-container image
observations for readable Agents in the selected Namespace. Turn it off in
Settings to hide diagnostics and stop new image reads. **Refresh** retries
unavailable metadata and updates the snapshot.
[Debug sidebar fields](console/debug-fields.md) defines every field, Docker and
Kubernetes differences, inspection scope, and unavailable states.

## Manage credentials

[Manage credentials in the Console](../guides/console/secrets.md) explains how to
create a Source, replace a static value and remove a credential. Exact Source
`read` access shows metadata. Using or changing the Source requires separate
permissions. Stored values are write-only.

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
Namespace Configurations and Credential Sources remain. See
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
requires Agent update. Replacing a static Source value requires `update` on that Source.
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

The create form's **Workspace files** tab contains editable OpenClaw defaults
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

A failed write keeps the editor contents. An unknown outcome disables Save until
Reload confirms the file or its absence. Review what loaded, or enter new content
when the file is missing, before saving again. A denial or unavailable read leaves
Save disabled. The editor never replays a write. Each file saves independently.
For an unavailable gateway, follow the
[workspace access setup](../guides/deploy/workspace-routing.md#agent-workspace-files).

## Open the native admin UI

When browser access is available, the Agent header shows **Open chat** for
`interact` or **Open Agent UI** for `administer`. Administration takes precedence.
See [native access](agent-native-admin.md).
Deployment success triggers another check.

After a denied status check, the link stays hidden across navigation, reloads
and background updates. If you regain access, click **Refresh** in the page
header. The Console checks your permissions for this Agent. If they allow
either action, it asks the Controller which link, if any, is available.
You can also open a new tab or sign in again.

The panel explains when the Agent needs to start, has no selected version
or does not support browser access. Installation administrators can
[share an Agent](console/agent-sharing.md) with an existing person.

**Open Agent UI** opens the Agent's selected version in a new tab, even
from a draft or older version. Its visible warning explains that Gateway managed mode restricts
administrative changes by default. OCE deployments can overwrite changes made
while managed mode is off. Use OCE for durable configuration. The tab uses a shared cookie or a [host-only exchange](agent-native-admin.md#host-only-session-exchange).
Activity there does not renew the Console session.

## Routes

Supported pages are `/console/login`, `/console/agents`,
`/console/agents/new`, `/console/agents/:agentId`, `/console/backends`,
`/console/namespaces`, `/console/credentials`, and `/console/settings`. `/console/` resolves the session
and opens Agents. A page path with trailing slashes opens that page with status `200`, and the
address bar then shows it without them; the query, tab and hash stay. Unknown console paths
return `404` and show a generic not-found page.
See the [request flow](../flows/platform-console.md) and
[local testing](../testing/local.md) for implementation and verification.
