# Edit Agent Configuration, plugins, and workspace files

These are the **Configuration**, **Plugins**, and **Workspace files** tabs of the
[Agent detail page](agent-details.md). Configuration and plugin changes apply only
after **Deploy new version**; a workspace file save applies at once.

## Configuration tab

The tab shows one card for each part of the Configuration: the **Configuration
draft** or **Configuration snapshot** summary, then **Settings**, which holds the
native document, and **Gateway channel proxy**. The draft adds **Collaboration
and safety** and **Gateway managed mode**. The help under each control states
what the control does and what it risks.

**Settings** shows the native document in two views. **JSON** is the document.
**Settings** is a form that the Console generates from the
[schema of the pinned OpenClaw runtime](../../reference/configuration/runtime-schema.md).
The two views show the same document, and the Console opens the view that you
selected last. To [change a setting in the form](#change-a-setting-in-the-settings-view),
open the draft's editor.

| Field                                  | Meaning                                                                                                          |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **Model**                              | Primary model configured for the Agent.                                                                          |
| **Execution mode**                     | Embedded runs the harness within the gateway; Dedicated runs it separately.                                      |
| **Backend (experimental)**             | Installation-configured Backend associated with this Agent; model credentials come from Harness authentication.  |
| **Harness authentication**             | Saved authentication binding, such as a ChatGPT service account ID. It is not a credential value or login check. |
| **Created**                            | Creation time of the displayed Configuration or version.                                                         |
| **Harness**                            | Version's harness identifier and integration version. This is not the installed Codex CLI version.               |
| **Compute**                            | Version's Compute Driver identifier and implementation.                                                          |
| **View admitted native configuration** | Expands the version's formatted native JSON. The draft uses **View native Configuration**.                       |

In the draft, **Enable gateway password access** stages the generated-password
reference; authentication mode and proxy settings stay unchanged. The Compute
Driver owns the password; the Console shows only its reference. If the saved
reference is one OpenClaw cannot read, such as one without a provider, the page
shows the refusal and **Deploy new version** stays disabled; use the button to
replace it. If `secrets.defaults` holds an alias OpenClaw refuses, the page names
that setting instead and hides the button: fix the alias in the editor first.
If OpenClaw cannot read the generated reference on the default env alias, for
example because that provider's `allowlist` omits `OPENCLAW_GATEWAY_PASSWORD`,
the page states why and hides the button until you fix it.

**Collaboration and safety** shows two Gateway settings as a deployment of the
draft applies them, and whether each value is the default or set in the
Configuration:

- **Other participants can steer a running turn**
  (`messages.queue.allowCollaborativeSteering`, default on): another Gateway
  participant in the conversation can add guidance to a running turn. The turn
  keeps the identity and permissions of the participant who started it, even when
  the participant steering has fewer. Participants are channel users or local
  operators with distinct Gateway identities. OCE native admin and workspace
  access share one Gateway identity, so this setting does not separate OCE users.
  When steering is off, the Gateway queues their message as a separate turn by
  default. If you set `messages.queue.collaborativeSteeringFallback` to `"reject"`,
  the Gateway asks the participant to resend the message with `/followup`.
- **apply_patch changes files only in the workspace**
  (`tools.exec.applyPatch.workspaceOnly`, default on).

**Strict mode** turns collaborative steering off and restricts `apply_patch` to
the workspace. Turning Strict mode off removes those two settings. Setting an
individual toggle back to its default removes just that value. Changing the
toggles requires Configuration `update`. Save the draft, then deploy a new version.

Use **Edit Configuration** to change the native document. **Save Configuration**
requires an object. **Cancel** discards edits. From a saved version,
**Edit current Configuration** opens the current draft. Editing requires Configuration
`read` and `update`. You can remove or replace a Source you cannot use.
You need `operate` on each Credential Source you keep.

Saving preserves existing versions. **Deploy new version** applies the saved
settings. Other Agents that share this Configuration use them on their next
deployment.

### Change a setting in the Settings view

1. Select **Edit Configuration**, then **Settings**. The first time, the
   Console reads the runtime schema before it shows the form.
2. Type part of the setting's name in **Search settings** and select a match.
   You can also choose a section in **Section**. A dot marks a section that
   sets a value. The search finds a list or a set of named entries, not the
   settings in its items: search for the list, then open the item.
3. Change the value in its row. Select **?** to read the full help, the path of
   the setting, its default, and a documentation link. Select **Reset to
   default** (↺) to remove the value. The runtime then uses its default. A text
   box that you clear sets empty text if the setting accepts it; the box then
   shows **Empty**. A credential box that you clear removes the value. A list or
   a set of named entries stays, empty, when you remove its last item.
4. Select **JSON** to read the document that the save sends, then select
   **Save Configuration**.

The form does not show the `channels` and `plugins` settings; use the
**Channels** and **Plugins** tabs or the JSON view. A setting that the form
cannot show as a control has an **Edit in JSON** button, for example a Secret
reference or text with a line break. If the document has a
setting that the schema does not have, the form names it above the sections and
keeps it. Select **Open JSON** to edit that setting. The form does not check a
value against the schema: the save applies the same checks as a JSON edit. JSON
that the Console cannot read keeps the JSON view until you correct it. If the
Console cannot read the schema, a line under the header row says so and the
JSON view stays. Select **Settings** to try again.

Create Agent has the same two views on its **Configuration** tab. There, Enter
in a setting changes the setting and does not create the Agent.

If a number such as `1e400` exceeds JavaScript's finite range, the Console stops
the save, keeps your draft, and shows the error under **Configuration JSON**.
Replace the value with a number closer to zero, then select **Save Configuration**
again.

If a draft contains `security.preset`, remove that field in **Edit Configuration**.
If you used `corporate`, set the restrictions you relied on explicitly before
saving. For example, set `tools.fs.workspaceOnly` to
`true` to confine file tools to the workspace. When a channel is enabled, OCE
already separates direct-message sessions by default (`session.dmScope`). Strict mode
leaves those settings alone. Also review any restrictions you relied on for
command approvals, elevated execution, session visibility, and messaging between
Agents or conversations. OCE isolates each Agent and requires OpenClaw's own
sandbox to stay off. See the [former preset values](https://github.com/openclaw/openclaw/blob/762a2fe60cc37cf6b8c9d05e61c329866e0d3f6f/docs/gateway/security/presets.md#what-the-presets-select)
and [OCE's deployment defaults](../../reference/configuration.md#agent-references-and-immutable-versions).

Unsaved Configuration JSON blocks deployment. You can switch tabs or view a
saved version and return to your edits. Save or cancel **Network proxy** edits
before switching. While a save is pending or a reload is required, you cannot
deploy, switch Agent tabs or change versions.

Before saving, the Console checks the Agent’s Configuration and its generation.
The API rejects a stale generation.

- **Save conflict.** Select **Reload draft**. If you can still edit the same
  Configuration, the Console can reapply changes to the latest values.
  Check overlaps and skipped choices. Save only the changes you still need.
- **Outcome unknown.** The save may have succeeded. Your edits are read-only.
  Select **JSON** to see the full draft. Note any non-sensitive changes you still
  need. **Reload draft** discards your edits. Check the saved values before
  editing again.

Invalid JSON stays in the editor. If the Agent or Configuration check before
saving returns `403`, the Console clears this Agent’s local drafts and sends no
update. A conflict preserves focus and text selection if you moved to
another control while saving. If you stayed on **Checking Configuration…**,
focus moves to **Reload draft**.

Backend, execution mode, and Harness authentication are Agent fields, not native
Configuration JSON. See the [Configuration reference](../../reference/configuration.md).

## Plugins tab

On dedicated OpenClaw or Codex, [select a Namespace release](../topics/plugins-configure.md#import-a-plugin-for-a-dedicated-agent)
to add skills, remote MCP servers or both. With a model API key, Codex can use
bundled and imported plugins through `occ-plugin`. If the plugin lists several
**MCP servers**, check each server you need. Choose an account or
**Public (no credentials)** when offered. To deploy an MCP-only release,
enable at least one tool across its servers. On OpenClaw, check for workspace skills with the
same name before deploying.

In **Open draft** → **Plugins**, edit the Agent's existing selections and
tool policies with **Configure plugins** or **Plugin selections JSON**. For dedicated Codex, you need
`read` and `update` on the active Agent and a Driver that offers a catalog.

To browse hosted Codex plugins, sign in with ChatGPT or use a Codex service account
token. The tab preloads the first page with the draft’s bound
[Credential Source](../../reference/drivers/plugin.md#iam). You and the Agent
need `operate` on that Source. The browser never receives the token.

The draft credential can differ from the running version’s. Browsing does not grant app access. Search and tool
lookups show loading indicators. You can still edit saved selections and
**Plugin selections JSON** when browsing is unavailable.

In **Configure plugins**, **Enable all** and **Disable all** change the listed
tools for the selected plugin or MCP server. Use **Filter tools** to limit
**Enable matching** and **Disable matching** to the results. These actions set
individual tool overrides and keep the plugin defaults. Check for tools that
can write data before you enable all. Disabling a managed MCP tool clears its
approval setting.

If **Plugin selections JSON** contains a number too large in magnitude to save,
such as `1e400`, the Console keeps the draft and asks you to correct it before
saving or editing it in the picker. You can still browse the catalog if it is
available. The Plugin Driver still validates its own policy fields when you save.

An open Slack approver search keeps its query and results when you return to the
browser tab and still have Agent access. Moving to another Console control closes
the results; focus the search field to open them again. Switching Agent tabs and
returning keeps a completed query.

Select **Save plugin selections** to update the Agent's desired plugin map, then
**Deploy new version** to apply it. Saving does not alter a saved version
or the reusable Configuration. An empty map removes all Agent-owned plugin
selections on the next deployment. The selected Plugin Driver validates policy
at save and deployment; installation and app access are checked later during
startup. A rejected save leaves the running version unchanged. For policy
limits and errors, see [Agent plugins](../../reference/agent-plugins.md).
Saving requires Agent `update`, `operate` on each Credential Source bound by
the Agent or its Configuration, and `read` on any ChatGPT service account used
for Harness authentication. If a grant is missing, the Console shows a read-only
summary of selections and default plugin approvers and names the missing grant.

If you see **Plugin selections changed**, the Console stopped before saving.
If you see **Outcome unknown**, your changes may already be saved. Note any edits
you want to keep, then select **Reload plugin selections**. Reload reads the Agent
without repeating the save. A failed reload cannot resolve an unknown save outcome.

When you see **Plugin selections reloaded**, the saved selections and approvers
have replaced your draft. If they match what you intended, continue to **Deploy
new version**. Otherwise, edit the reloaded settings and save only the changes
you still need.

When viewing a saved version, the **Plugins** tab shows that version's
saved selection. Return to **Open draft** to make another edit.
Native `values.plugins` in **Edit Configuration** controls the runtime's native
plugin allowlist and is separate from these Agent-owned selections.

## Workspace files tab

If the gateway or the API does not answer, each affected file shows the reason
under its editor, and one notice above the files names those files. The empty box
does not mean the file is empty. Check that the Agent is running, then select
**Retry**.

**Retry** does not read a file that has unsaved edits or an unknown save outcome.
Select **Reload** for that file. **Reload** replaces your unsaved edits with the
current file.

These are live files belonging to the Agent, even when you browse an older
version. They are not historical copies or Configuration fields.

| File          | Typical role                                      |
| ------------- | ------------------------------------------------- |
| `AGENTS.md`   | Workspace instructions and operating conventions. |
| `SOUL.md`     | Behavior, tone, and boundaries.                   |
| `IDENTITY.md` | Agent identity and presentation.                  |
| `USER.md`     | Context about the person the Agent assists.       |

Choose a file with its desktop tab or the phone **Workspace file** dropdown.
The description explains its role. Switching files keeps unsaved text and each
file's indicator shows Unsaved, Loading, Missing, Read-only, or Needs attention.
Each editor loads independently. Its status reports loading, success, or failure.
If the editor warns that the file changed while you were away, review your draft
before choosing **Save** to replace the file or **Reload** to discard your edits.
Save creates or replaces only the selected file and does not deploy a version.

Each file allows up to 16 KiB of valid UTF-8 text. Concurrent saves use the last
writer's contents. Reading requires Agent `read`, saving requires `operate`, and
access needs a selected version with a reachable gateway. Without `operate`, the
files are read-only and a note above them names the grant. An uncertain save
requires Reload to confirm contents or file absence before another save. A confirmed
missing file opens an empty editor; read failures leave Save disabled. See
[Workspace Files](../topics/workspace-files.md).
